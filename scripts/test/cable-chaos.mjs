/**
 * Cable pulls at random moments — `npm run test:chaos`.
 *
 * A throwaway Hub with a stand-in adb (fake-adb.mjs). Over many rounds a
 * "device" hands over batches of tickets with photos, the way the app does
 * (src/guard/cable/dock.ts), while the test:
 *   • cuts uploads off half-way (the connection dies mid-photo),
 *   • unplugs the cable at a random point in the batch (the dock key dies),
 *   • plugs back in and sends everything again (as the app does: anything not
 *     confirmed is sent again; confirmed tickets would be archived).
 * At the end every ticket must be on the laptop EXACTLY ONCE, with both photos
 * and its fine — no losses, no duplicates, no half-written photos.
 */
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..', '..');
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'pp-chaos-'));
const adbDir = path.join(work, 'adb');
fs.mkdirSync(adbDir);
const PORT = 5100 + Math.floor(Math.random() * 300);
const ROUNDS = Number(process.env.ROUNDS) || 25;
const PER_ROUND = 8;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let seed = 20261125;
const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31);
let passed = 0;
function ok(c, what) {
  if (!c) throw new Error(`FAILED: ${what}`);
  passed += 1;
  console.log(`  ok  ${what}`);
}
async function api(method, p, { body, token, key } = {}) {
  const r = await fetch(`http://127.0.0.1:${PORT}${p}`, { method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(key ? { 'x-dock-key': key } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: r.status, data: await r.json().catch(() => null) };
}
/** Start sending a body and kill the connection part-way through — a pulled cable. */
function cutUpload(p, key, body) {
  return new Promise((resolve) => {
    const data = Buffer.from(JSON.stringify(body));
    const req = http.request({ host: '127.0.0.1', port: PORT, path: p, method: 'POST', headers: { 'Content-Type': 'application/json', 'Content-Length': data.length, 'x-dock-key': key } });
    req.on('error', () => resolve('cut'));
    req.on('response', (res) => {
      res.resume();
      resolve(`answered ${res.statusCode}`);
    });
    req.write(data.subarray(0, Math.floor(data.length * (0.2 + rnd() * 0.6))));
    setTimeout(() => req.destroy(), 30);
  });
}

const server = spawn(process.execPath, [path.join(root, 'server', 'index.js')], {
  env: { ...process.env, PORT: String(PORT), HOST: '127.0.0.1', DATA_DIR: path.join(work, 'data'), ADB_PATH: path.join(root, 'scripts', 'test', 'fake-adb.mjs'), FAKE_ADB_DIR: adbDir, HUB_NAME: 'Chaos Hub', OPEN_BROWSER: '0', WEB_DIR: '', PP_DOCK_RESYNC_MS: '600000' },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let log = '';
server.stdout.on('data', (d) => (log += d));
server.stderr.on('data', (d) => (log += d));

const dockFile = path.join(adbDir, 'dock.json');
async function plugIn() {
  fs.rmSync(dockFile, { force: true });
  fs.writeFileSync(path.join(adbDir, 'connected'), 'device');
  for (let i = 0; i < 150; i++) {
    if (fs.existsSync(dockFile)) {
      const d = JSON.parse(fs.readFileSync(dockFile, 'utf8'));
      const nonce = crypto.randomBytes(16).toString('hex');
      const hi = await api('POST', '/api/dock/device/hello', { key: d.key, body: { nonce, deviceId: 'chaos-dev', guard: { id: 'guard1', name: 'Chaos Guard' }, waiting: { tickets: PER_ROUND, patrols: 0 } } });
      if (hi.status === 200) return d.key;
    }
    await sleep(100);
  }
  throw new Error('FAILED: the Hub did not wake the device');
}
let token = '';
/** Pull the cable and wait until the laptop has noticed (it looks every 2 s). */
async function unplug() {
  fs.rmSync(path.join(adbDir, 'connected'), { force: true });
  for (let i = 0; i < 100; i++) {
    const r = await api('GET', '/api/dock', { token });
    if (!r.data?.devices?.length) return;
    await sleep(150);
  }
  throw new Error('FAILED: the laptop did not notice the unplug');
}

const photo = () => crypto.randomBytes(20_000 + Math.floor(rnd() * 60_000)).toString('base64');
function ticket(i) {
  const id = crypto.randomUUID();
  const now = Date.now();
  const plate = { emirate: 'AD', code: String(1 + (i % 20)), number: String(10000 + i) };
  return {
    payload: {
      t: 'PPCABLE1',
      ex: now,
      rec: { id, ref: `PV-CHAOS-${i}`, type: 'no-parking', severity: 'medium', plate: { ...plate, source: 'ocr' }, location: { areaId: 'reem', landmark: 'Chaos', gps: { lat: 24.49, lng: 54.4, accuracy: 6, demo: true } }, notes: '', guardId: 'guard1', guardName: 'Chaos Guard', deviceId: 'chaos-dev', deviceLabel: 'Chaos V3e', capturedAt: now - 60_000, capturedOffline: true },
      fine: { opId: `op-${id}`, at: now, method: 'sunmi', notice: { ref: `PV-CHAOS-${i}`, issuedAt: now, dueAt: now + 30 * 864e5, observedAt: now - 60_000, plate, typeId: 'no-parking', typeLabel: 'No parking', code: 'P-101', fine: 200, areaLabel: '', landmark: '', gps: null, officerName: 'Chaos Guard', officerId: 'guard1', photos: 2, layout: { paper: 58, authority: 'A', department: 'D', footer: 'F', payDays: 30 }, copy: 'original' } },
      ph: [],
    },
    photos: { vehicle: { type: 'image/jpeg', data: photo() }, plate: { type: 'image/jpeg', data: photo() } },
  };
}

let currentKey = '';
try {
  for (let i = 0; i < 100; i++) {
    if ((await api('GET', '/api/health').catch(() => ({}))).status === 200) break;
    await sleep(200);
  }
  token = (await api('POST', '/api/auth/login', { body: { username: 'supervisor', password: 'Astrikos2026' } })).data.token;
  const before = (await api('GET', '/api/violations?limit=5000', { token })).data.violations.length;
  const all = [];
  let cuts = 0;
  let unplugs = 0;
  for (let round = 0; round < ROUNDS; round++) {
    const batch = Array.from({ length: PER_ROUND }, (_, k) => ticket(round * PER_ROUND + k));
    all.push(...batch);
    let pending = batch;
    // Keep plugging in until the device has handed the whole batch over (as a guard would).
    for (let attempt = 0; pending.length; attempt++) {
      if (process.env.DEBUG) console.log(`round ${round} attempt ${attempt}: ${pending.length} to send`);
      if (attempt > 20) throw new Error("FAILED: a batch never got across");
      currentKey = await plugIn();
      const pullAt = pending.length > 1 && rnd() < 0.5 ? 1 + Math.floor(rnd() * (pending.length - 1)) : -1; // unplug before this ticket
      const left = [];
      for (const [k, t] of pending.entries()) {
        if (k === pullAt) {
          await unplug();
          unplugs += 1;
          left.push(...pending.slice(k));
          break;
        }
        if (rnd() < 0.25) {
          await cutUpload('/api/dock/device/ticket', currentKey, t); // dies half-way
          cuts += 1;
          left.push(t); // not confirmed: the app sends it again
          continue;
        }
        const r = await api('POST', '/api/dock/device/ticket', { key: currentKey, body: t });
        if (r.status === 401) {
          left.push(...pending.slice(k));
          break;
        }
        if (r.status !== 201 && r.status !== 200) throw new Error(`FAILED: ticket refused ${r.status} ${JSON.stringify(r.data)}`);
      }
      if (pullAt < 0) await api('POST', '/api/dock/device/done', { key: currentKey, body: { archived: pending.length - left.length, failed: 0 } });
      pending = left;
      if (pullAt < 0) {
        await unplug();
        unplugs += 0;
      }
    }
  }
  ok(true, `${ROUNDS} rounds, ${all.length} tickets, ${cuts} uploads cut half-way, ${unplugs} cables pulled mid-batch`);

  const list = (await api('GET', '/api/violations?limit=5000', { token })).data.violations;
  ok(list.length === before + all.length, `every ticket is on the laptop exactly once (${list.length - before} of ${all.length})`);
  const byRef = new Map();
  for (const v of list) byRef.set(v.ref, (byRef.get(v.ref) ?? 0) + 1);
  ok(all.every((t) => byRef.get(t.payload.rec.ref) === 1), 'no ticket stored twice');
  const sample = list.filter((v) => /^PV-CHAOS-/.test(v.ref));
  const photosOk = sample.every((v) => v.photos.length === 2);
  ok(photosOk, 'every ticket has both photos');
  const files = fs.readdirSync(path.join(work, 'data', 'uploads'));
  const referenced = new Set(sample.flatMap((v) => v.photos.map((p) => path.basename(p.url ?? p.path ?? p.filename ?? ''))));
  ok([...referenced].every((f) => files.includes(f)), 'every photo the tickets point to is on disk');
  const fines = sample.filter((v) => (v.notices ?? []).length === 1).length;
  ok(fines === all.length, 'every fine logged once');
  console.log(`\n  All ${passed} checks passed.\n`);
} catch (e) {
  console.error(`\n  ${e.message}\n\n--- server log (tail) ---\n${log.split('\n').slice(-30).join('\n')}`);
  process.exitCode = 1;
} finally {
  server.kill();
  await sleep(500);
  try {
    fs.rmSync(work, { recursive: true, force: true, maxRetries: 3 });
  } catch {}
}
