/**
 * `npm run guide:shots` — the screenshots in the install guide (START HERE.html),
 * each with the spot to tap or click marked.
 *
 * Drives Microsoft Edge (or Google Chrome) headless over the DevTools protocol
 * against throwaway copies of the laptop app (fresh demo data) and the Android
 * app's web bundle — the real screens, walked through exactly as a guard and a
 * supervisor would: record a violation, issue the fine, save the ticket
 * pictures, import them on the laptop, load and walk a patrol route.
 *
 * Needs `npm run build:lan` and `npm run android:build` first (dist, dist-native).
 * Writes scripts/guide/shots/*.jpg and scripts/guide/shots.json (the marks, as
 * percentages of each picture). `npm run package` puts them in the guide.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';

const root = path.resolve(import.meta.dirname, '..');
const OUT = path.join(root, 'scripts', 'guide');
const SHOTS = path.join(OUT, 'shots');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pp-guide-'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const PLATES = path.join(root, 'test-plates');

const WEB_PORT = 4611;
const NATIVE_PORT = 4612;
const DEBUG_PORT = 9341;

for (const d of ['dist', 'dist-native']) if (!fs.existsSync(path.join(root, d, 'index.html'))) throw new Error(`${d}/ is missing — run npm run build:lan and npm run android:build first`);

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
function startServer(port, webDir) {
  const dataDir = path.join(tmp, `data-${port}`);
  const p = spawn(process.execPath, ['server/index.js'], {
    cwd: root,
    env: { ...process.env, PORT: String(port), HOST: '127.0.0.1', WEB_DIR: path.join(root, webDir), DATA_DIR: dataDir, OPEN_BROWSER: '0' },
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

startServer(WEB_PORT, 'dist');
startServer(NATIVE_PORT, 'dist-native');
await waitHttp(`http://127.0.0.1:${WEB_PORT}/api/health`);
await waitHttp(`http://127.0.0.1:${NATIVE_PORT}/api/health`);

/* ── the browser ──────────────────────────────────────────────────────────── */
// The plate scanner's live camera shows a real-looking plate (Chrome's fake camera reads an MJPEG file).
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
    this.listeners = new Set();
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
      } else if (m.method) for (const l of this.listeners) l(m);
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

/** In every page: find things by text the way a person would ("the button that says …"). */
const HELPERS = `(() => {
  const vis = (el) => { const r = el.getBoundingClientRect(); const s = getComputedStyle(el); return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none'; };
  window.__pp = {
    find(q) {
      let scope = document;
      if (q.within) scope = [...document.querySelectorAll(q.within)].filter(vis).pop() || document;
      if (q.sel) return [...scope.querySelectorAll(q.sel)].filter(q.hidden ? () => true : vis)[q.nth || 0] || null;
      const want = q.text.toLowerCase();
      const pool = [...scope.querySelectorAll(q.tags || 'button,a,summary,[role=button],[role=switch],label,input,select,textarea,h1,h2,h3,h4,b,strong,div,span,p,li,figure,dd,dt')].filter(vis);
      const text = (el) => (el.innerText || el.value || el.getAttribute('aria-label') || el.getAttribute('placeholder') || '').replace(/\\s+/g, ' ').trim().toLowerCase();
      const hits = pool.filter((el) => (q.exact ? text(el) === want : text(el).includes(want)));
      hits.sort((a, b) => { const x = a.getBoundingClientRect(), y = b.getBoundingClientRect(); return x.width * x.height - y.width * y.height; });
      let el = hits[q.nth || 0] || null;
      if (el && q.interactive !== false) el = el.closest('button,a,summary,[role=button],[role=switch],label') || el;
      return el;
    },
    rect(q) { const el = this.find(q); if (!el) return null; const r = el.getBoundingClientRect(); return { x: r.left, y: r.top, w: r.width, h: r.height, vw: innerWidth, vh: innerHeight }; },
    click(q) { const el = this.find(q); if (!el) throw new Error('Not found: ' + JSON.stringify(q)); el.scrollIntoView({ block: 'center' }); el.click(); return true; },
    reveal(q) { const el = this.find(q); if (!el) throw new Error('Not found: ' + JSON.stringify(q)); el.scrollIntoView({ block: q.block || 'center' }); return true; },
    has(q) { return Boolean(this.find(q)); },
  };
})();`;

const manifest = {};
fs.rmSync(SHOTS, { recursive: true, force: true });
fs.mkdirSync(SHOTS, { recursive: true });

class Page {
  static async open({ width, height, dpr, mobile, ua, origin, init = '' }) {
    const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' });
    const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
    const p = new Page(sessionId);
    await p.send('Page.enable');
    await p.send('Runtime.enable');
    await p.send('DOM.enable');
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
  /**
   * Save a screenshot with what to tap/click ringed in red and numbered (①②…) —
   * drawn into the picture itself, so it shows the same in Word, a PDF or on paper.
   */
  async shot(name, marks = []) {
    await sleep(550);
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
  /** The picture an <img> shows (a ticket card, a QR code), saved to a file. */
  async saveImage(sel, file, nth = 0) {
    const b64 = await this.eval(`(async () => { const img = document.querySelectorAll(${JSON.stringify(sel)})[${nth}]; const b = await (await fetch(img.src)).blob(); const buf = new Uint8Array(await b.arrayBuffer()); let s = ''; for (let i = 0; i < buf.length; i += 0x8000) s += String.fromCharCode(...buf.subarray(i, i + 0x8000)); return btoa(s); })()`);
    fs.writeFileSync(file, Buffer.from(b64, 'base64'));
    return file;
  }
}

const IPHONE_UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/131.0.6778.73 Mobile/15E148 Safari/604.1';
const ANDROID_UA = 'Mozilla/5.0 (Linux; Android 14; SM-A546E) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.6778.81 Mobile Safari/537.36';
const PHONE = { width: 390, height: 844, dpr: 1.6, mobile: true };
const LAPTOP = { width: 1366, height: 768, dpr: 1, mobile: false };
const web = `http://127.0.0.1:${WEB_PORT}`;
const native = `http://127.0.0.1:${NATIVE_PORT}`;
const cards = [];

/* ── phone: one violation, start to finish ───────────────────────────────── */
async function recordViolation(p, prefix, { scanShots }) {
  await p.click('Record a violation', 900);
  if (scanShots) await p.shot(`${prefix}capture-photos`, [{ text: 'Vehicle', interactive: false, sel: '.g-shot', nth: 0 }, { sel: '.g-shot', nth: 1 }]);
  await p.setFiles('input[type=file]', [path.join(PLATES, '06-abudhabi-7-90316-tilted.jpg')], 0); // the vehicle photo
  await p.click({ sel: '.g-shot', nth: 1 }, 1200); // Scan plate → live camera
  let scanned = false;
  try {
    await p.waitFor(`__pp.has({sel:'.ps-shutter'}) && !document.querySelector('.ps-shutter').disabled`, 12_000);
    await sleep(2500); // let the reader start and the camera settle
    if (scanShots) await p.shot(`${prefix}scan`, [{ sel: '.ps-shutter', round: true, pad: 8 }, { text: 'Photo only' }]);
    await p.click({ sel: '.ps-shutter' }, 800);
    await p.waitFor(`__pp.has({text:'Use plate'}) || __pp.has({text:'Yes, use it'}) || (__pp.has({text:'Use photo'}) && !__pp.has({text:'Reading the plate', interactive:false}))`, 40_000);
    if (scanShots) await p.shot(`${prefix}scan-result`, [(await p.has({ text: 'Use plate' })) ? 'Use plate' : (await p.has({ text: 'Yes, use it' })) ? 'Yes, use it' : 'Use photo']);
    await p.click((await p.has({ text: 'Use plate' })) ? 'Use plate' : (await p.has({ text: 'Yes, use it' })) ? 'Yes, use it' : 'Use photo', 900);
    scanned = true;
  } catch (e) {
    console.warn(`  ! plate scanner: ${e.message.split('\n')[0]} — using a plate photo instead`);
    if (await p.has({ sel: '.ps-wrap' })) await p.click({ sel: '.ps-round' }, 600);
    await p.setFiles('input[type=file]', [path.join(PLATES, '01-abudhabi-13-48217.jpg')], 1);
    await sleep(4000);
  }
  // The plate code is small on the plate and often not read — the guard types it, as the app asks.
  if (!(await p.eval(`document.querySelector('input[aria-label="Plate code"]').value`))) await p.type('input[aria-label="Plate code"]', '13');
  if (!(await p.eval(`document.querySelector('input[aria-label="Plate number"]').value`))) await p.type('input[aria-label="Plate number"]', '48217');
  await p.reveal({ sel: '.g-types', block: 'start' });
  await p.click({ sel: '.g-type', nth: 0 }, 500);
  if (scanShots) await p.shot(`${prefix}capture-type`, [{ sel: '.g-plate-row', interactive: false }, { sel: '.g-type.is-on' }]);
  await p.reveal({ text: 'Save violation' });
  if (scanShots) await p.shot(`${prefix}capture-save`, ['Save violation']);
  await p.click('Save violation', 1800);
  return scanned;
}

/* ── iPhone (the web app, offline mode, from the Home Screen) ─────────────── */
console.log('iPhone');
{
  const p = await Page.open({
    ...PHONE,
    ua: IPHONE_UA,
    origin: web,
    init: `try { localStorage.setItem('pp.offlineMode','1'); localStorage.setItem('pp.installHint','hidden'); } catch {}
           try { Object.defineProperty(navigator, 'standalone', { get: () => true }); } catch {}`,
  });
  await p.goto(`${web}/app`);
  await p.waitText('Sign in');
  await p.type('#u', 'guard1');
  await p.type('#p', 'Astrikos2026');
  await p.shot('iphone-signin', [{ sel: '#u', pad: 4 }, { sel: '#p', pad: 4 }, { text: 'Sign in', tags: 'button' }]);
  await p.click({ text: 'Sign in', tags: 'button' }, 1800);
  await p.waitText('Record a violation');
  await p.shot('phone-home', [{ sel: '.g-record' }, { sel: '.g-fab', round: true }]);
  await recordViolation(p, 'phone-', { scanShots: true });
  await p.waitText('Issue without printing', 15_000);
  await sleep(4200); // the "Saved" toast fades first
  await p.shot('iphone-print', ['Issue without printing']);
  await p.click('Issue without printing', 1500);
  if (await p.has({ text: 'Done' })) await p.click('Done', 800);
  await p.eval(`document.querySelector('.g-sheet-wrap') && document.querySelector('.g-sheet-wrap').click(), true`);
  await sleep(800);
  await p.reveal({ sel: '.g-cable-card' });
  await p.shot('phone-home-cable', [{ sel: '.g-cable-card' }]);
  await p.click({ sel: '.g-cable-card' }, 900);
  await p.waitFor(`__pp.has({text:'to Photos'}) && !__pp.find({text:'to Photos'}).disabled`, 20_000);
  await p.shot('iphone-cable-sheet', [{ text: 'to Photos', tags: 'button' }]);
  cards.push(await p.saveImage('.g-cable-cards img', path.join(tmp, 'ticket-iphone.png')));
  await p.eval(`document.querySelector('.g-sheet-head .icon-btn').click(), true`);
  await sleep(600);

  // Settings: Online switch, Q&A, version.
  await p.click({ text: 'Settings', tags: 'button' }, 900);
  await p.shot('phone-settings', [{ sel: '[role=switch]' }, { text: 'Q&A', tags: 'button' }]);
  await p.click({ text: 'Q&A', tags: 'button' }, 900);
  await p.click({ text: 'How do I send tickets to the laptop by cable?', tags: 'summary' }, 500);
  await p.shot('phone-qa', []);
  await p.eval(`document.querySelector('.g-sheet-head .icon-btn').click(), true`);
  await sleep(500);
  globalThis.iphone = p;
}

/* ── Android app (the APK's own screens) ──────────────────────────────────── */
console.log('Android');
{
  const p = await Page.open({ ...PHONE, ua: ANDROID_UA, origin: native, init: `try { } catch {}` });
  await p.goto(`${native}/`);
  await p.waitText('Sign in');
  await p.type('#u', 'guard2');
  await p.type('#p', 'Astrikos2026');
  await p.shot('android-signin', [{ sel: '#u', pad: 4 }, { sel: '#p', pad: 4 }, { text: 'Sign in', tags: 'button' }]);
  await p.click({ text: 'Sign in', tags: 'button' }, 1800);
  await p.waitText('Record a violation');
  await recordViolation(p, 'android-', { scanShots: false });
  await p.waitText('Issue without printing', 15_000);
  await sleep(4200); // the "Saved" toast fades first
  await p.shot('android-print', [{ text: 'Print notice', tags: 'button' }, 'Issue without printing']);
  await p.click('Issue without printing', 1500);
  if (await p.has({ text: 'Done' })) await p.click('Done', 800);
  await p.eval(`document.querySelector('.g-sheet-wrap') && document.querySelector('.g-sheet-wrap').click(), true`);
  await sleep(800);
  await p.click({ sel: '.g-cable-card' }, 900);
  await p.waitFor(`__pp.has({text:'to this phone'}) && !__pp.find({text:'to this phone'}).disabled`, 20_000);
  await p.shot('android-cable-sheet', [{ text: 'to this phone', tags: 'button' }]);
  cards.push(await p.saveImage('.g-cable-cards img', path.join(tmp, 'ticket-android.png')));
  await p.eval(`document.querySelector('.g-sheet-head .icon-btn').click(), true`);
  await sleep(600);
  // The printer, in Settings.
  await p.click({ text: 'Settings', tags: 'button' }, 900);
  await p.reveal({ text: 'Bluetooth printer (direct)', block: 'center' });
  await p.shot('android-printer', [{ sel: '.pn-method.is-on' }]);
  await p.reveal({ text: 'Choose printer', tags: 'button', block: 'center' });
  await p.shot('android-printer-choose', [{ text: 'Choose printer', tags: 'button' }]);
  await p.reveal({ text: 'Test print', tags: 'button', block: 'center' });
  await p.shot('android-printer-test', [{ text: '58 mm', tags: 'button' }, { text: 'Test print', tags: 'button' }]);
  globalThis.android = p;
}

/* ── laptop: dashboard, import, patrol route code ─────────────────────────── */
console.log('Laptop');
{
  const p = await Page.open({ ...LAPTOP, origin: web, init: `try { localStorage.setItem('pp.theme','dark'); } catch {}` });
  await p.goto(`${web}/`);
  await p.waitText('Sign in');
  await p.type('#cu', 'supervisor');
  await p.type('#cp', 'Astrikos2026');
  await p.shot('laptop-signin', [{ sel: '#cu', pad: 4 }, { sel: '#cp', pad: 4 }, { text: 'Sign in', tags: 'button' }]);
  await p.click({ text: 'Sign in', tags: 'button' }, 2500);
  await p.waitFor(`__pp.has({sel:'.c-receive-btn'})`, 20_000);
  await sleep(1500);
  await p.shot('laptop-dashboard', [{ sel: '.c-receive-btn' }]);
  await p.click({ sel: '.c-receive-btn' }, 900);
  await p.shot('laptop-receive', [{ text: 'Choose pictures from the phone', tags: 'button' }]);

  // A patrol report from the iPhone needs the route first: show the route code on the laptop.
  await p.eval(`document.querySelector('.modal-backdrop, .c-modal-wrap, [class*=modal] .icon-btn')?.click(), true`);
  await p.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
  await p.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
  await sleep(600);
  await p.click({ text: 'Field Team', tags: 'button,a' }, 1800);
  await p.reveal({ text: 'Patrol routes', tags: 'h3', interactive: false, block: 'start' });
  await p.shot('laptop-routes', [{ text: 'Code for phone', tags: 'button', nth: 0 }, { text: 'New route', tags: 'button' }]);
  await p.click({ text: 'Code for phone', tags: 'button', nth: 0 }, 1200);
  await p.waitFor(`__pp.has({sel:'.c-route-code img'})`, 10_000);
  await p.shot('laptop-route-code', [{ sel: '.c-route-code img', pad: 2 }]);
  const qr = await p.saveImage('.c-route-code img', path.join(tmp, 'route-code.png'));
  await p.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
  await p.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
  await sleep(600);

  // iPhone: load the route from a photo of the code, walk it, hand the report over.
  console.log('iPhone patrol');
  const ph = globalThis.iphone;
  await ph.click({ text: 'Patrol', tags: 'button' }, 1200);
  await ph.shot('phone-patrol-empty', [{ text: 'Scan route code', tags: 'button' }]);
  await ph.click({ text: 'Scan route code', tags: 'button' }, 1500);
  await ph.waitText('Take a photo of the code', 10_000);
  await ph.setFiles('.ps-wrap input[type=file]', [qr], 0);
  await ph.waitText('Start patrol', 15_000);
  await ph.shot('phone-patrol-loaded', [{ text: 'Start patrol', tags: 'button' }]);
  await ph.click({ text: 'Start patrol', tags: 'button' }, 1200);
  for (let i = 0; i < 3; i++) if (await ph.has({ text: "I'm at", tags: 'button' })) await ph.click({ text: "I'm at", tags: 'button' }, 900);
  await ph.reveal({ text: 'Finish patrol', tags: 'button' });
  await ph.shot('phone-patrol-walk', [{ text: "I'm at", tags: 'button' }, { text: 'Demo: walk the route', tags: 'button' }, { text: 'Finish patrol', tags: 'button' }]);
  await ph.click({ text: 'Finish patrol', tags: 'button' }, 1200);
  await ph.click({ text: 'Home', tags: 'button' }, 900);
  await ph.click({ sel: '.g-cable-card' }, 900);
  await ph.waitFor(`__pp.has({text:'to Photos'}) && !__pp.find({text:'to Photos'}).disabled && document.querySelectorAll('.g-cable-cards img').length >= 1`, 20_000);
  const n = await ph.eval(`document.querySelectorAll('.g-cable-cards img').length`);
  for (let i = 0; i < n; i++) {
    const alt = await ph.eval(`document.querySelectorAll('.g-cable-cards img')[${i}].alt`);
    if (/Patrol/.test(alt)) cards.push(await ph.saveImage('.g-cable-cards img', path.join(tmp, 'patrol-iphone.png'), i));
  }

  // Laptop: import everything the phones saved, plus an ordinary photo (skipped).
  console.log('Laptop import');
  await p.click({ sel: '.c-receive-btn' }, 900);
  await p.setFiles('input[type=file][multiple]', [...cards, path.join(PLATES, '03-dubai-A-27654.jpg')]);
  await p.waitFor(`__pp.has({sel:'.cable-summary'}) && !document.querySelector('.cable-summary .spin')`, 30_000);
  await sleep(800);
  await p.shot('laptop-imported', [{ sel: '.cable-summary', interactive: false }, { text: 'Open', tags: 'button', nth: 0 }]);
  await p.click({ text: 'Open', tags: 'button', nth: 0 }, 1500);
  await p.reveal({ text: 'Received over USB cable', within: '.c-drawer', interactive: false });
  await p.shot('laptop-ticket', [{ text: 'Received over USB cable', within: '.c-drawer', interactive: false }]);
  await p.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
  await p.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
  await sleep(600);
}

/* ── the phone and computer screens the app cannot capture (drawn in os-screens.html) ── */
console.log('Drawings');
{
  const html = path.join(OUT, 'os-screens.html');
  const ids = [...fs.readFileSync(html, 'utf8').matchAll(/<section class="fig" id="([\w-]+)"/g)].map((m) => m[1]);
  const p = await Page.open({ width: 1600, height: 1000, dpr: 1.5, mobile: false, origin: 'file://' });
  for (const id of ids) {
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

fs.writeFileSync(path.join(OUT, 'shots.json'), JSON.stringify(manifest, null, 1));
console.log(`\n${Object.keys(manifest).length} screenshots → scripts/guide/shots\n`);
try {
  await cdp.send('Browser.close');
} catch {}
cleanup();
await sleep(2000); // the browser lets go of its profile folder
try {
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 });
} catch {
  console.warn(`(could not remove ${tmp} — delete it later)`);
}
process.exit(0);
