/**
 * `npm run guide:shots:dock` — the screenshots of the SUNMI / automatic USB
 * handover screens for the user guide (scripts/make-user-guide.mjs).
 *
 * The real screens, end to end: a throwaway laptop Hub (fresh demo data) with
 * a stand-in adb (scripts/test/fake-adb.mjs) that "plugs in" a SUNMI V3e, and
 * the Android app's own web bundle (dist-native) in a phone-sized headless
 * browser. The app's two native parts are played in the page — the Dock plugin
 * (the cable events) and the FinePrinter plugin (a SUNMI built-in printer) —
 * and everything else is the real app talking to the real Hub: the HMAC check,
 * the tickets with photos and fines, the archive, the dashboard's
 * "Devices on USB" panel and handover log.
 *
 * Also renders the drawings android-debugging, android-allow-usb and
 * dock-overview from scripts/guide/os-screens.html.
 *
 * Needs `npm run build:lan` and `npm run android:build` first (dist, dist-native).
 * ADDS to scripts/guide/shots (+ shots.json); the other pictures come from
 * `npm run guide:shots`.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';

const root = path.resolve(import.meta.dirname, '..');
const OUT = path.join(root, 'scripts', 'guide');
const SHOTS = path.join(OUT, 'shots');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pp-guide-dock-'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const PLATES = path.join(root, 'test-plates');
const FAKE_ADB = path.join(root, 'scripts', 'test', 'fake-adb.mjs');

const HUB_PORT = 4621; // the laptop: dashboard (dist) + the USB dock
const APP_PORT = 4622; // serves the Android app's web bundle (dist-native)
const DEBUG_PORT = 9351;
const HUB_NAME = 'Site office laptop';

for (const d of ['dist', 'dist-native']) if (!fs.existsSync(path.join(root, d, 'index.html'))) throw new Error(`${d}/ is missing — run npm run build:lan and npm run android:build first`);
fs.mkdirSync(SHOTS, { recursive: true });
const manifestFile = path.join(OUT, 'shots.json');
const manifest = fs.existsSync(manifestFile) ? JSON.parse(fs.readFileSync(manifestFile, 'utf8')) : {};

const exe = [
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
].find((p) => fs.existsSync(p));
if (!exe) throw new Error('Needs Microsoft Edge or Google Chrome');

/* ── throwaway servers ────────────────────────────────────────────────────── */
const children = [];
const adbDir = path.join(tmp, 'adb'); // the laptop's "USB port"
const noAdbDir = path.join(tmp, 'adb-none'); // the app server sees no device, ever
fs.mkdirSync(adbDir);
fs.mkdirSync(noAdbDir);
function startServer(port, webDir, fakeDir) {
  const p = spawn(process.execPath, ['server/index.js'], {
    cwd: root,
    env: { ...process.env, PORT: String(port), HOST: '127.0.0.1', WEB_DIR: path.join(root, webDir), DATA_DIR: path.join(tmp, `data-${port}`), OPEN_BROWSER: '0', ADB_PATH: FAKE_ADB, FAKE_ADB_DIR: fakeDir, HUB_NAME },
    stdio: 'ignore',
  });
  children.push(p);
}
async function waitHttp(url, ms = 30_000) {
  const end = Date.now() + ms;
  for (;;) {
    try {
      const r = await fetch(url);
      if (r.ok) return r;
    } catch {}
    if (Date.now() > end) throw new Error(`Timed out waiting for ${url}`);
    await sleep(300);
  }
}
const cleanup = () => {
  for (const c of children) {
    try {
      c.kill();
    } catch {}
  }
};
process.on('exit', cleanup);
process.on('SIGINT', () => process.exit(1));

startServer(HUB_PORT, 'dist', adbDir);
startServer(APP_PORT, 'dist-native', noAdbDir);
await waitHttp(`http://127.0.0.1:${HUB_PORT}/api/health`);
await waitHttp(`http://127.0.0.1:${APP_PORT}/api/health`);

/* ── the browser ──────────────────────────────────────────────────────────── */
const camFile = path.join(tmp, 'plate.mjpeg');
fs.copyFileSync(path.join(PLATES, '01-abudhabi-13-48217.jpg'), camFile);
children.push(
  spawn(
    exe,
    [
      '--headless=new',
      `--remote-debugging-port=${DEBUG_PORT}`,
      `--user-data-dir=${path.join(tmp, 'profile')}`,
      '--no-first-run',
      '--no-default-browser-check',
      '--hide-scrollbars',
      '--mute-audio',
      '--disable-extensions',
      '--use-fake-ui-for-media-stream',
      '--use-fake-device-for-media-stream',
      `--use-file-for-fake-video-capture=${camFile}`,
      'about:blank',
    ],
    { stdio: 'ignore' },
  ),
);
const { webSocketDebuggerUrl } = await (await waitHttp(`http://127.0.0.1:${DEBUG_PORT}/json/version`)).json();

class CDP {
  constructor(url) {
    this.id = 0;
    this.pending = new Map();
    this.ws = new WebSocket(url);
    this.ready = new Promise((res, rej) => {
      this.ws.onopen = res;
      this.ws.onerror = rej;
    });
    this.ws.onmessage = (ev) => {
      const m = JSON.parse(ev.data);
      if (m.id && this.pending.has(m.id)) {
        const { res, rej } = this.pending.get(m.id);
        this.pending.delete(m.id);
        m.error ? rej(new Error(`${m.error.message}`)) : res(m.result);
      }
    };
  }
  send(method, params = {}, sessionId) {
    const id = ++this.id;
    this.ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
    return new Promise((res, rej) => this.pending.set(id, { res, rej }));
  }
}
const cdp = new CDP(webSocketDebuggerUrl);
await cdp.ready;

/** In every page: find things by text the way a person would (same helpers as guide-shots.mjs). */
const HELPERS = `(() => {
  const vis = (el) => { const r = el.getBoundingClientRect(); const s = getComputedStyle(el); return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none'; };
  window.__pp = {
    find(q) {
      let scope = document;
      if (q.within) scope = [...document.querySelectorAll(q.within)].filter(vis).pop() || document;
      if (q.sel) return [...scope.querySelectorAll(q.sel)].filter(q.hidden ? () => true : vis)[q.nth || 0] || null;
      const want = q.text.toLowerCase();
      const pool = [...scope.querySelectorAll(q.tags || 'button,a,summary,[role=button],[role=switch],[role=tab],label,input,select,textarea,h1,h2,h3,h4,b,strong,div,span,p,li,figure,dd,dt')].filter(vis);
      const text = (el) => (el.innerText || el.value || el.getAttribute('aria-label') || el.getAttribute('placeholder') || '').replace(/\\s+/g, ' ').trim().toLowerCase();
      const hits = pool.filter((el) => (q.exact ? text(el) === want : text(el).includes(want)));
      hits.sort((a, b) => { const x = a.getBoundingClientRect(), y = b.getBoundingClientRect(); return x.width * x.height - y.width * y.height; });
      let el = hits[q.nth || 0] || null;
      if (el && q.interactive !== false) el = el.closest('button,a,summary,[role=button],[role=switch],[role=tab],label') || el;
      return el;
    },
    rect(q) { const el = this.find(q); if (!el) return null; const r = el.getBoundingClientRect(); return { x: r.left, y: r.top, w: r.width, h: r.height, vw: innerWidth, vh: innerHeight }; },
    click(q) { const el = this.find(q); if (!el) throw new Error('Not found: ' + JSON.stringify(q)); el.scrollIntoView({ block: 'center' }); el.click(); return true; },
    reveal(q) { const el = this.find(q); if (!el) throw new Error('Not found: ' + JSON.stringify(q)); el.scrollIntoView({ block: q.block || 'center' }); return true; },
    has(q) { return Boolean(this.find(q)); },
  };
})();`;

/**
 * The Android app's native side, played in the page: Capacitor sends plugin
 * calls that have a "PluginHeader" to window.Capacitor.nativePromise /
 * nativeCallback — exactly what the APK's Java plugins answer on a device.
 *   Dock         usbState(), and the 'usb' / 'dock' events (window.__dockFire)
 *   FinePrinter  a SUNMI V3e with its built-in printer, ready, 58 mm paper
 */
const NATIVE_SIDE = `(() => {
  const listeners = {};
  let n = 0;
  window.__usb = { connected: false, configured: false, debugging: false, fileTransfer: false };
  window.__dockFire = (event, data) => { if (event === 'usb') window.__usb = data; (listeners[event] || []).forEach((cb) => cb(data)); return true; };
  const sunmi = { available: true, sunmiDevice: true, model: 'V3e', state: 1, problem: null, paper: 58, device: 'SUNMI V3e' };
  const methods = (names) => names.map((name) => ({ name, rtype: name === 'addListener' ? 'callback' : 'promise' }));
  window.Capacitor = {
    PluginHeaders: [
      { name: 'Dock', methods: methods(['usbState', 'health', 'addListener', 'removeListener', 'removeAllListeners']) },
      { name: 'FinePrinter', methods: methods(['listPrinters', 'printEscPos', 'rawbt', 'shareImage', 'systemPrint', 'sunmiStatus', 'printSunmi', 'addListener', 'removeListener']) },
    ],
    nativePromise: async (plugin, method) => {
      if (plugin === 'Dock' && method === 'usbState') return window.__usb;
      if (plugin === 'Dock' && method === 'health') return { storageFree: 9.6e9, storageTotal: 16e9, batteryPct: 71, batteryTempC: 38, charging: true, model: 'SUNMI V3e', android: '11' };
      if (plugin === 'FinePrinter' && method === 'sunmiStatus') return sunmi;
      if (plugin === 'FinePrinter' && method === 'listPrinters') return { printers: [] };
      if (plugin === 'FinePrinter' && method === 'printSunmi') { await new Promise((r) => setTimeout(r, 900)); return {}; }
      return {};
    },
    nativeCallback: (plugin, method, opts, cb) => { (listeners[opts.eventName] ||= []).push(cb); return String(++n); },
  };
})();`;

class Page {
  static async open({ width, height, dpr, mobile, ua, origin, init = '' }) {
    const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' });
    const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
    const p = new Page(sessionId);
    await p.send('Page.enable');
    await p.send('Runtime.enable');
    await p.send('DOM.enable');
    await p.send('Network.enable');
    await p.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: dpr, mobile });
    if (ua) await p.send('Emulation.setUserAgentOverride', { userAgent: ua });
    if (mobile) await p.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
    await p.send('Emulation.setTimezoneOverride', { timezoneId: 'Asia/Dubai' });
    await p.send('Emulation.setGeolocationOverride', { latitude: 24.4885, longitude: 54.3637, accuracy: 12 });
    if (origin.startsWith('http')) await cdp.send('Browser.grantPermissions', { origin, permissions: ['geolocation', 'videoCapture'] });
    await p.send('Page.addScriptToEvaluateOnNewDocument', { source: HELPERS + init });
    return p;
  }
  constructor(sessionId) {
    this.sessionId = sessionId;
  }
  send(method, params) {
    return cdp.send(method, params, this.sessionId);
  }
  async goto(url) {
    await this.send('Page.navigate', { url });
    await this.waitFor('document.readyState === "complete" && window.__pp', 20_000);
    await sleep(900);
  }
  async eval(expression) {
    const r = await this.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
    return r.result.value;
  }
  async waitFor(expression, ms = 15_000) {
    const end = Date.now() + ms;
    for (;;) {
      try {
        if (await this.eval(expression)) return;
      } catch {}
      if (Date.now() > end) throw new Error(`Timed out: ${expression}`);
      await sleep(200);
    }
  }
  has(q) {
    return this.eval(`window.__pp && __pp.has(${JSON.stringify(q)})`);
  }
  waitText(text, ms) {
    return this.waitFor(`window.__pp && __pp.has(${JSON.stringify({ text, interactive: false })})`, ms);
  }
  async click(q, wait = 600) {
    await this.eval(`__pp.click(${JSON.stringify(typeof q === 'string' ? { text: q } : q)})`);
    await sleep(wait);
  }
  async type(sel, text) {
    await this.eval(`(() => { const el = document.querySelector(${JSON.stringify(sel)}); el.scrollIntoView({block:'center'}); el.focus(); el.select?.(); return true; })()`);
    await this.send('Input.insertText', { text });
    await sleep(200);
  }
  async setFiles(sel, files, nth = 0) {
    const { root: doc } = await this.send('DOM.getDocument', { depth: -1 });
    const { nodeIds } = await this.send('DOM.querySelectorAll', { nodeId: doc.nodeId, selector: sel });
    if (!nodeIds[nth]) throw new Error(`No file input ${sel}`);
    await this.send('DOM.setFileInputFiles', { nodeId: nodeIds[nth], files });
    await sleep(700);
  }
  async reveal(q) {
    await this.eval(`__pp.reveal(${JSON.stringify(typeof q === 'string' ? { text: q, interactive: false } : q)})`);
    await sleep(450);
  }
  async escape() {
    await this.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
    await this.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
    await sleep(600);
  }
  /** A screenshot with what to tap/click ringed in red and numbered (①②…), as in guide-shots.mjs. */
  async shot(name, marks = []) {
    await sleep(550);
    await this.eval('document.getAnimations().forEach((a) => { try { if (a.effect && a.effect.getTiming().iterations !== Infinity) a.finish(); } catch {} }), true'); // windows rising into place
    const out = [];
    for (const [i, m0] of marks.entries()) {
      const m = typeof m0 === 'string' ? { text: m0 } : m0;
      const r = await this.eval(`__pp.rect(${JSON.stringify(m)})`);
      if (!r) throw new Error(`${name}: nothing to mark for ${JSON.stringify(m)}`);
      if (r.y < -1 || r.y + r.h > r.vh + 1 || r.x < -1 || r.x + r.w > r.vw + 1) throw new Error(`${name}: ${JSON.stringify(m)} is outside the picture`);
      const pad = m.pad ?? 5;
      const x = Math.max(2, r.x - pad);
      const y = Math.max(2, r.y - pad);
      const w = Math.min(r.vw - 2, r.x + r.w + pad) - x;
      const h = Math.min(r.vh - 2, r.y + r.h + pad) - y;
      out.push({ n: m.n ?? i + 1, x, y, w, h, round: Boolean(m.round) });
    }
    await this.eval(`(() => {
      const o = document.createElement('div');
      o.id = '__marks';
      o.style.cssText = 'position:fixed;inset:0;z-index:2147483647;pointer-events:none';
      for (const m of ${JSON.stringify(out)}) {
        const b = document.createElement('div');
        b.style.cssText = 'position:absolute;box-sizing:border-box;left:' + m.x + 'px;top:' + m.y + 'px;width:' + m.w + 'px;height:' + m.h + 'px;border:3px solid #ff3b30;border-radius:' + (m.round ? '50%' : '12px') + ';box-shadow:0 0 0 3px rgba(255,59,48,.3),0 0 16px rgba(255,59,48,.5)';
        const n = document.createElement('div');
        const bx = Math.max(2, Math.min(innerWidth - 32, m.x - 13)), by = Math.max(2, Math.min(innerHeight - 32, m.y - 13));
        n.textContent = m.n;
        n.style.cssText = 'position:absolute;left:' + bx + 'px;top:' + by + 'px;width:28px;height:28px;border-radius:50%;background:#ff3b30;color:#fff;font:800 16px/24px Arial,sans-serif;text-align:center;border:2px solid #fff;box-shadow:0 2px 6px rgba(0,0,0,.45)';
        o.append(b, n);
      }
      document.body.append(o);
      return true;
    })()`);
    const { data } = await this.send('Page.captureScreenshot', { format: 'jpeg', quality: 82 });
    await this.eval(`document.getElementById('__marks')?.remove(), true`);
    fs.writeFileSync(path.join(SHOTS, `${name}.jpg`), Buffer.from(data, 'base64'));
    const [vw, vh] = await this.eval('[innerWidth, innerHeight]');
    manifest[name] = { w: vw, h: vh, marks: out.length };
    console.log(`  ✓ ${name}${out.length ? ` (${out.length} mark${out.length > 1 ? 's' : ''})` : ''}`);
  }
}

/* I18N_COLLECT=1: also walk the remaining screens and list the English that has no Arabic yet (src/lib/i18n-ar.ts). */
const COLLECT = process.env.I18N_COLLECT === '1';
const COLLECT_INIT = COLLECT ? 'window.__i18nCollect = true;' : '';
const ANDROID_UA = 'Mozilla/5.0 (Linux; Android 11; V3e Build/RKQ1.211119.001; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/131.0.6778.81 Mobile Safari/537.36';
const PHONE = { width: 390, height: 844, dpr: 1.6, mobile: true };
const LAPTOP = { width: 1366, height: 768, dpr: 1, mobile: false };
const hub = `http://127.0.0.1:${HUB_PORT}`;
const app = `http://127.0.0.1:${APP_PORT}`;

/* ── one violation, start to finish (as guide-shots.mjs, with a typed plate) ── */
async function recordViolation(p, plate, typeNth) {
  await p.click('Record a violation', 900);
  await p.setFiles('input[type=file]', [path.join(PLATES, plate.vehicle)], 0); // the vehicle photo
  await p.setFiles('input[type=file]', [path.join(PLATES, plate.photo)], 1); // the plate photo
  await sleep(4500); // the plate reader runs on the photo
  await p.eval(`(() => { const set = (sel, v) => { const el = document.querySelector(sel); if (!el.value) { const d = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value'); d.set.call(el, v); el.dispatchEvent(new Event('input', { bubbles: true })); } }; set('input[aria-label="Plate code"]', ${JSON.stringify(plate.code)}); set('input[aria-label="Plate number"]', ${JSON.stringify(plate.number)}); return true; })()`);
  await p.reveal({ sel: '.g-types', block: 'start' });
  await p.click({ sel: '.g-type', nth: typeNth }, 500);
  await p.click('Save violation', 1800);
}

/* ── laptop: signed in, Receive from phone open ───────────────────────────── */
console.log('Laptop');
const lap = await Page.open({ ...LAPTOP, origin: hub, init: `try { localStorage.setItem('pp.theme','dark'); if (!localStorage.getItem('pp.lang')) localStorage.setItem('pp.lang','en'); } catch {}` + COLLECT_INIT });
await lap.goto(`${hub}/`);
await lap.waitText('Sign in');
await lap.type('#cu', 'supervisor');
await lap.type('#cp', 'Astrikos2026');
await lap.click({ text: 'Sign in', tags: 'button' }, 2500);
await lap.waitFor(`__pp.has({sel:'.c-receive-btn'})`, 20_000);
await sleep(1200);
await lap.click({ sel: '.c-receive-btn' }, 1200);
await lap.waitFor(`__pp.has({sel:'.dock-section'})`, 10_000);
await lap.reveal({ sel: '.dock-section', block: 'start' });
await lap.shot('laptop-dock-empty', [{ sel: '.dock-switch' }, { sel: '.dock-empty', interactive: false }]);

/* ── the SUNMI device: the Android app ────────────────────────────────────── */
console.log('SUNMI device');
const dev = await Page.open({ ...PHONE, ua: ANDROID_UA, origin: app, init: NATIVE_SIDE + `try { if (!localStorage.getItem('pp.lang')) localStorage.setItem('pp.lang','en'); } catch {}` + COLLECT_INIT });
await dev.goto(`${app}/`);
await dev.waitText('Sign in', 30_000).catch(async (e) => {
  console.error('device page:', await dev.eval(`location.href + ' :: ' + document.body.innerText.slice(0, 400)`).catch(() => '?'));
  throw e;
});
await dev.type('#u', 'guard2');
await dev.type('#p', 'Astrikos2026');
await dev.click({ text: 'Sign in', tags: 'button' }, 1800);
await dev.waitText('Record a violation');

// Ticket 1: printed on the built-in printer.
await recordViolation(dev, { vehicle: '06-abudhabi-7-90316-tilted.jpg', photo: '01-abudhabi-13-48217.jpg', code: '13', number: '48217' }, 0);
await dev.waitText('Issue without printing', 15_000);
await sleep(4200); // the "Saved" toast fades first
await dev.waitFor(`document.querySelector('.n-primary') && !document.querySelector('.n-primary').disabled`, 10_000); // signed
await sleep(900);
await dev.shot('sunmi-print', [{ text: 'Print notice', tags: 'button' }]);
// The whole notice (English + Arabic, signed QR code), as it prints.
const noticePng = path.join(tmp, 'notice.png');
{
  const b64 = await dev.eval(`(async () => { const img = document.querySelector('.pn-paper img'); const b = await (await fetch(img.src)).blob(); const buf = new Uint8Array(await b.arrayBuffer()); let s = ''; for (let i = 0; i < buf.length; i += 0x8000) s += String.fromCharCode(...buf.subarray(i, i + 0x8000)); return btoa(s); })()`);
  fs.writeFileSync(noticePng, Buffer.from(b64, 'base64'));
  fs.copyFileSync(noticePng, path.join(SHOTS, 'notice-bilingual.png'));
  const dims = await dev.eval(`[document.querySelector('.pn-paper img').naturalWidth, document.querySelector('.pn-paper img').naturalHeight]`);
  manifest['notice-bilingual'] = { w: dims[0], h: dims[1], marks: 0, type: 'png' };
  console.log(`  ✓ notice-bilingual (${dims[0]}×${dims[1]})`);
}
await dev.click({ text: 'Print notice', tags: 'button' }, 2500);
if (await dev.has({ text: 'Done' })) await dev.click('Done', 800);
await dev.eval(`document.querySelector('.g-sheet-wrap') && document.querySelector('.g-sheet-wrap').click(), true`);
await sleep(800);

// Ticket 2 and 3: fine issued without printing.
for (const [i, pl] of [
  { vehicle: '03-dubai-A-27654.jpg', photo: '03-dubai-A-27654.jpg', code: 'A', number: '27654' },
  { vehicle: '06-abudhabi-7-90316-tilted.jpg', photo: '06-abudhabi-7-90316-tilted.jpg', code: '7', number: '90316' },
].entries()) {
  await recordViolation(dev, pl, i + 1);
  await dev.waitText('Issue without printing', 15_000);
  await sleep(1200);
  await dev.click('Issue without printing', 1500);
  if (await dev.has({ text: 'Done' })) await dev.click('Done', 800);
  await dev.eval(`document.querySelector('.g-sheet-wrap') && document.querySelector('.g-sheet-wrap').click(), true`);
  await sleep(800);
}

// Settings → Fine printer: the built-in printer, chosen by itself.
await dev.click({ text: 'Settings', tags: 'button' }, 900);
await dev.reveal({ sel: '.pn-method.is-on', block: 'center' });
await dev.shot('sunmi-printer', [{ sel: '.pn-method.is-on' }]);
await dev.click({ text: 'Home', tags: 'button' }, 900);

/* ── plate lists on the laptop (they reach the device at the plug-in) ─────── */
{
  const tok = await lap.eval(`(() => { for (const k of Object.keys(localStorage)) { const v = localStorage.getItem(k); if (v && v.includes('"token"')) try { return JSON.parse(v).token; } catch {} } return null; })()`);
  const post = (list, body) => fetch(`${hub}/api/plate-lists/${list}`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tok}` }, body: JSON.stringify(body) });
  await post('exempt', { emirate: 'AD', code: '7', number: '90316', reason: 'Staff permit 2231', until: '2027-06-30' });
  await post('exempt', { emirate: 'DXB', code: 'F', number: '505', reason: 'People of Determination permit' });
  await post('watch', { emirate: 'SHJ', code: '3', number: '44120', reason: 'Towing order — tell the supervisor' });
  await lap.escape();
  await lap.click({ text: 'Violations', tags: '.nav-item' }, 1500);
  await lap.click({ text: 'Plate lists', tags: 'button' }, 1500);
  await sleep(1200);
  await lap.shot('laptop-plate-lists', [{ sel: '.c-seg button', nth: 0 }, { sel: '.c-plates-add' }, { text: 'Import CSV', tags: 'button' }]);
  await lap.escape();
  await lap.click({ text: 'Dashboard', tags: '.nav-item' }, 1500);
  await lap.click({ sel: '.c-receive-btn' }, 1200);
  await lap.reveal({ sel: '.dock-section', block: 'start' });
}

/* ── plug in ──────────────────────────────────────────────────────────────── */
console.log('Plug in');
// USB debugging still off: the device says what is missing.
await dev.eval(`__dockFire('usb', { connected: true, configured: true, debugging: false, fileTransfer: false })`);
await sleep(600);
await dev.eval(`scrollTo(0, 0), true`);
await dev.shot('dock-usb-nodebug', [{ sel: '.g-dock', interactive: false }]);

// Debugging on, but "Allow" not tapped yet: the laptop asks for it.
await dev.eval(`__dockFire('usb', { connected: true, configured: true, debugging: true, fileTransfer: false })`);
fs.writeFileSync(path.join(adbDir, 'connected'), 'unauthorized');
await lap.waitFor(`__pp.has({sel:'.dock-device'})`, 15_000);
await sleep(800);
await lap.reveal({ sel: '.dock-section', block: 'start' });
await lap.shot('laptop-dock-allow', [{ sel: '.dock-device', interactive: false }]);

// Allowed: the laptop links the cable and wakes the app (fake adb records the dock key).
fs.writeFileSync(path.join(adbDir, 'connected'), 'device');
const dockFile = path.join(adbDir, 'dock.json');
for (let i = 0; i < 100 && !fs.existsSync(dockFile); i++) await sleep(200);
if (!fs.existsSync(dockFile)) throw new Error('The laptop did not wake the app');
const req = JSON.parse(fs.readFileSync(dockFile, 'utf8'));

// A slow cable, so the progress can be seen.
await dev.send('Network.emulateNetworkConditions', { offline: false, latency: 150, downloadThroughput: 60_000, uploadThroughput: 60_000 });
await dev.eval(`__dockFire('dock', ${JSON.stringify({ key: req.key, port: HUB_PORT, hub: req.hub })})`);
await dev.waitFor(`document.querySelector('.g-dock .g-dock-bar span') && parseFloat(document.querySelector('.g-dock .g-dock-bar span').style.width) > 0`, 60_000);
await dev.shot('dock-sending', [{ sel: '.g-dock', interactive: false }]);
await lap.waitFor(`document.querySelector('.dock-device') && /Receiving|ticket/i.test(document.querySelector('.dock-device').innerText)`, 20_000).catch(() => {});
await lap.reveal({ sel: '.dock-section', block: 'start' });
await lap.shot('laptop-dock-syncing', [{ sel: '.dock-device', interactive: false }]);
// With the window closed, the dashboard shows the handover in a corner card.
await lap.escape();
await lap.waitFor(`__pp.has({sel:'.dock-toast'})`, 10_000);
await lap.shot('laptop-dock-toast', [{ sel: '.dock-toast', interactive: false }]);

await dev.waitText('Handed over to', 120_000);
await dev.send('Network.emulateNetworkConditions', { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 });
await dev.eval(`scrollTo(0, 0), true`);
await dev.shot('dock-done', [{ sel: '.g-dock', interactive: false }]);

// The laptop: done, Sync now, the handover log.
await lap.click({ sel: '.c-receive-btn' }, 1200);
await lap.waitFor(`__pp.has({sel:'.dock-log'})`, 20_000);
await lap.eval(`document.querySelector('.dock-log').open = true, true`);
await sleep(500);
await lap.reveal({ sel: '.dock-section', block: 'start' });
await lap.shot('laptop-dock-done', [{ sel: '.dock-device', interactive: false }, { text: 'Sync now', tags: 'button' }, { sel: '.dock-log summary' }]);
await lap.escape();
await lap.click({ text: 'Violations', tags: 'button,a' }, 2000);
await lap.shot('laptop-violations', []);

// The device: Records → Archived.
await dev.click({ text: 'Records', tags: 'button' }, 1000);
await dev.click({ text: 'Archived', tags: '[role=tab],button' }, 900);
await dev.shot('phone-archived', [{ text: 'Archived', tags: '[role=tab]' }, { text: 'nothing is deleted', tags: 'p', interactive: false }]);

// The exempt list reached the device at the plug-in: entering that plate warns.
await dev.click({ text: 'Home', tags: 'button' }, 900);
await dev.click('Record a violation', 1200);
await dev.eval(`(() => { const set = (sel, v) => { const el = document.querySelector(sel); Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(el, v); el.dispatchEvent(new Event('input', { bubbles: true })); }; set('input[aria-label="Plate code"]', '7'); set('input[aria-label="Plate number"]', '90316'); return true; })()`);
await sleep(700);
await dev.reveal({ sel: '.g-exempt', block: 'center' });
await dev.shot('phone-exempt', [{ sel: '.g-exempt', interactive: false }]);
await dev.click({ text: 'Back', tags: 'button' }, 900);
if (await dev.has({ text: 'Discard', tags: 'button' })) await dev.click({ text: 'Discard', tags: 'button' }, 900);

// Verify a printed notice on the laptop — from a picture of it (the real QR code is read back).
await lap.click({ text: 'Verify notice', tags: 'button' }, 1200);
await lap.setFiles('input[type=file][accept="image/*"]', [noticePng]);
await lap.waitFor(`__pp.has({sel:'.g-verify'})`, 20_000);
await sleep(500);
const verdict = await lap.eval(`document.querySelector('.g-verify b')?.innerText`);
if (verdict !== 'Genuine') throw new Error(`The printed notice did not verify: ${verdict}`);
await lap.shot('laptop-verify', [{ text: 'Read from a photo', tags: 'button' }, { sel: '.g-verify', interactive: false }]);
await lap.escape();

// Data and backup.
await lap.click({ text: 'Data & backup', tags: 'button' }, 2500);
await sleep(2500);
await lap.shot('laptop-data-backup', [{ text: 'Back up now', tags: 'button' }]);
await lap.escape();

// Arabic: the device and the dashboard.
await dev.eval(`localStorage.setItem('pp.lang','ar'), true`);
await dev.goto(`${app}/`);
await sleep(1500);
await dev.shot('phone-arabic', []);
await lap.eval(`localStorage.setItem('pp.lang','ar'), true`);
await lap.goto(`${hub}/`);
await sleep(2500);
await lap.shot('laptop-arabic', [{ sel: '.c-lang' }]);
await dev.eval(`localStorage.setItem('pp.lang','en'), true`);
await lap.eval(`localStorage.setItem('pp.lang','en'), true`);
await dev.goto(`${app}/`);
await lap.goto(`${hub}/`);
await sleep(1500);

if (COLLECT) {
  console.log('Collecting the rest of the screens');
  const tryDo = async (what, fn) => {
    try {
      await fn();
    } catch (e) {
      console.warn(`  ! ${what}: ${e.message.split(String.fromCharCode(10))[0]}`);
    }
  };
  // Device: records + a record, patrol, settings, Q&A (every answer open), the cable sheet.
  await tryDo('records', async () => {
    await dev.click({ text: 'All', tags: '[role=tab]' }, 600);
    await dev.click({ sel: '.g-row' }, 1500);
    await dev.eval(`document.querySelector('.g-sheet-head .icon-btn')?.click(), true`);
    await sleep(600);
  });
  await tryDo('patrol', () => dev.click({ text: 'Patrol', tags: 'button' }, 1200));
  await tryDo('settings', async () => {
    await dev.click({ text: 'Settings', tags: 'button' }, 900);
    await dev.eval(`[...document.querySelectorAll('button')].filter(b => /Edit/.test(b.innerText)).forEach(b => b.click()), true`);
    await sleep(600);
  });
  await tryDo('q&a', async () => {
    await dev.click({ text: 'Q&A', tags: 'button' }, 900);
    await dev.eval(`document.querySelectorAll('summary').forEach(s => s.click()), true`);
    await sleep(800);
    await dev.escape();
  });
  await tryDo('cable sheet', async () => {
    await dev.click({ text: 'Home', tags: 'button' }, 900);
    await dev.click({ sel: '.g-cable-card' }, 1500);
    await dev.escape();
  });
  await tryDo('capture form', async () => {
    await dev.click('Record a violation', 1200);
    await dev.eval(`scrollTo(0, 99999), true`);
    await sleep(500);
    await dev.click({ text: 'Back', tags: 'button' }, 800);
  });
  // Laptop: every page, a ticket, the windows.
  for (const pg of ['Dashboard', 'Violations', 'AI Advisory', 'Field Team']) await tryDo(pg, () => lap.click({ text: pg, tags: '.nav-item' }, 2000));
  await tryDo('ticket', async () => {
    await lap.click({ text: 'Violations', tags: '.nav-item' }, 1500);
    await lap.eval(`document.querySelector('.c-records tbody tr')?.click(), true`);
    await sleep(1500);
    await lap.escape();
  });
  for (const w of ['Fine schedule', 'Plate lists', 'Verify notice']) await tryDo(w, async () => {
    await lap.click({ text: w, tags: 'button' }, 1500);
    await lap.escape();
  });
  await tryDo('data', async () => {
    await lap.click({ text: 'Data & backup', tags: 'button' }, 2500);
    await lap.escape();
  });
  await tryDo('receive', async () => {
    await lap.click({ sel: '.c-receive-btn' }, 1200);
    await lap.escape();
  });
  await tryDo('advisory', () => lap.click({ text: 'AI Advisory', tags: 'button', exact: false }, 1500));
  const devMissing = await dev.eval('[...(window.__i18nMissing || [])]');
  const lapMissing = await lap.eval('[...(window.__i18nMissing || [])]');
  const out = process.env.I18N_OUT || path.join(tmp, 'missing.json');
  fs.writeFileSync(out, JSON.stringify({ device: devMissing, dashboard: lapMissing }, null, 1));
  console.log(`  missing: device ${devMissing.length}, dashboard ${lapMissing.length} → ${out}`);
}

/* ── drawings ─────────────────────────────────────────────────────────────── */
console.log('Drawings');
{
  const html = path.join(OUT, 'os-screens.html');
  const p = await Page.open({ width: 1600, height: 1000, dpr: 1.5, mobile: false, origin: 'file://' });
  for (const id of ['android-debugging', 'android-allow-usb', 'dock-overview']) {
    await p.goto(`${new URL(`file:///${html.replace(/\\/g, '/')}`).href}?f=${id}#${id}`);
    const [w, h] = await p.eval(`(() => { const r = document.querySelector('.fig.on').getBoundingClientRect(); return [Math.ceil(r.width), Math.ceil(r.height)]; })()`);
    await p.send('Emulation.setDeviceMetricsOverride', { width: w, height: h, deviceScaleFactor: 1.5, mobile: false });
    await sleep(300);
    const nums = await p.eval(`[...new Set([...document.querySelectorAll('.fig.on [data-mark]')].map((e) => e.dataset.mark))].sort()`);
    const marks = [];
    for (const n of nums) {
      const count = await p.eval(`document.querySelectorAll('.fig.on [data-mark="${n}"]').length`);
      for (let i = 0; i < count; i++) marks.push({ sel: `.fig.on [data-mark="${n}"]`, nth: i, n: Number(n), interactive: false, pad: 4 });
    }
    await p.shot(`os-${id}`, marks);
  }
}

fs.writeFileSync(manifestFile, JSON.stringify(manifest, null, 1));
console.log(`\nshots.json now lists ${Object.keys(manifest).length} pictures\n`);
try {
  await cdp.send('Browser.close');
} catch {}
cleanup();
await sleep(2000);
try {
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 });
} catch {
  console.warn(`(could not remove ${tmp} — delete it later)`);
}
process.exit(0);
