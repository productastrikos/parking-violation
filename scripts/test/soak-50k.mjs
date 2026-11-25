/**
 * A laptop holding 50,000 tickets — `npm run test:soak`.
 *
 * Builds a store of 50,000 tickets (a busy site's year or more), starts the Hub
 * on it, and times what the dashboard and a docked device do: start-up, the
 * ticket list, stats, the AI pack, the device pack (repeat offenders over every
 * ticket), a new ticket arriving by cable, a save to disk and the daily copy.
 * Fails if any of them is slower than the limit below.
 */
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..', '..');
const N = Number(process.env.TICKETS) || 50_000;
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'pp-soak-'));
const data = path.join(work, 'data');
const adbDir = path.join(work, 'adb');
fs.mkdirSync(adbDir);
const PORT = 5500 + Math.floor(Math.random() * 300);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let passed = 0;
const results = [];
function ok(c, what) {
  if (!c) throw new Error(`FAILED: ${what}`);
  passed += 1;
  console.log(`  ok  ${what}`);
}
async function timed(label, limitMs, fn) {
  const t0 = performance.now();
  const out = await fn();
  const ms = Math.round(performance.now() - t0);
  results.push({ label, ms, limitMs });
  ok(ms <= limitMs, `${label}: ${ms} ms (limit ${limitMs} ms)`);
  return out;
}
async function api(method, p, { body, token, key } = {}) {
  const r = await fetch(`http://127.0.0.1:${PORT}${p}`, { method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(key ? { 'x-dock-key': key } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: r.status, data: await r.json().catch(() => null) };
}
function start() {
  const p = spawn(process.execPath, [path.join(root, 'server', 'index.js')], {
    env: { ...process.env, PORT: String(PORT), HOST: '127.0.0.1', DATA_DIR: data, ADB_PATH: path.join(root, 'scripts', 'test', 'fake-adb.mjs'), FAKE_ADB_DIR: adbDir, OPEN_BROWSER: '0', WEB_DIR: '' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  p.log = '';
  p.stdout.on('data', (d) => (p.log += d));
  p.stderr.on('data', (d) => (p.log += d));
  return p;
}
async function up() {
  for (let i = 0; i < 600; i++) {
    if ((await api('GET', '/api/health').catch(() => ({}))).status === 200) return;
    await sleep(100);
  }
  throw new Error('FAILED: the Hub did not start');
}

let server = start();
try {
  // 1. A seeded store, then grown to N tickets spread over 400 days.
  await up();
  server.kill();
  await sleep(800);
  const storeFile = path.join(data, 'store.json');
  const s = JSON.parse(fs.readFileSync(storeFile, 'utf8'));
  const base = s.violations;
  const now = Date.now();
  const out = [];
  for (let i = 0; i < N; i++) {
    const b = base[i % base.length];
    const t = now - Math.floor((i / N) * 400 * 86_400_000) - 60_000;
    out.push({ ...b, id: crypto.randomUUID(), ref: `PV-SOAK-${i}`, plate: { ...b.plate, number: String(10000 + (i % 30000)) }, capturedAt: t, receivedAt: t + 60_000, history: b.history?.slice(0, 2) ?? [] });
  }
  s.violations = out;
  fs.writeFileSync(storeFile, JSON.stringify(s));
  const mb = fs.statSync(storeFile).size / 1e6;
  console.log(`\n  store: ${N.toLocaleString('en-US')} tickets, ${mb.toFixed(1)} MB\n`);

  // 2. Start on it.
  server = start();
  await timed('Hub start-up with the full store', 15_000, up);
  const token = (await api('POST', '/api/auth/login', { body: { username: 'supervisor', password: 'Astrikos2026' } })).data.token;
  const list = await timed('dashboard ticket list (newest 5,000)', 3_000, () => api('GET', '/api/violations?limit=5000', { token }));
  ok(list.data.violations.length === 5000, 'the list returns 5,000 tickets');
  await timed('dashboard stats', 2_000, () => api('GET', '/api/stats', { token }));
  await timed('AI pack (forecast, hotspots, repeat offenders, anomalies)', 6_000, () => api('GET', '/api/intel', { token }));
  await timed('search one plate', 2_000, () => api('GET', '/api/violations?plate=AD|5|12345', { token }));

  // 3. A device plugs in: its pack, and a new ticket.
  fs.writeFileSync(path.join(adbDir, 'connected'), 'device');
  let dock;
  for (let i = 0; i < 100 && !dock; i++) {
    await sleep(150);
    if (fs.existsSync(path.join(adbDir, 'dock.json'))) dock = JSON.parse(fs.readFileSync(path.join(adbDir, 'dock.json'), 'utf8'));
  }
  ok(Boolean(dock), 'device plugged in and woken');
  await api('POST', '/api/dock/device/hello', { key: dock.key, body: { nonce: crypto.randomBytes(16).toString('hex'), deviceId: 'soak-dev', guard: { id: 'guard1', name: 'Soak' }, waiting: { tickets: 1, patrols: 0 } } });
  const pack = await timed('device pack (repeat offenders over every ticket)', 6_000, () => api('GET', '/api/dock/device/pack', { key: dock.key }));
  ok(Array.isArray(pack.data.watchlist), `device pack: ${pack.data.watchlist.length} plates on the watch list`);
  const id = crypto.randomUUID();
  const tk = { payload: { t: 'PPCABLE1', ex: now, rec: { id, ref: 'PV-SOAK-NEW', type: 'no-parking', severity: 'medium', plate: { emirate: 'AD', code: '9', number: '99999', source: 'manual' }, location: { areaId: 'reem', landmark: '', gps: null }, notes: '', guardId: 'guard1', guardName: 'Soak', deviceId: 'soak-dev', deviceLabel: 'Soak', capturedAt: now - 1000, capturedOffline: true }, fine: null, ph: [] }, photos: {} };
  const t1 = await timed('a new ticket arriving by cable', 2_000, () => api('POST', '/api/dock/device/ticket', { key: dock.key, body: tk }));
  ok(t1.status === 201, 'new ticket stored');
  const t2 = await timed('the same ticket again (duplicate check over every ticket)', 2_000, () => api('POST', '/api/dock/device/ticket', { key: dock.key, body: tk }));
  ok(t2.status === 200 && t2.data.duplicate, 'repeat recognised as a duplicate');

  // 4. The save to disk and the daily copy.
  await sleep(2500);
  const saved = JSON.parse(fs.readFileSync(storeFile, 'utf8'));
  ok(saved.violations.length === N + 1, 'the new ticket is saved to disk');
  const backups = fs.readdirSync(path.join(data, 'backups'));
  const gz = backups.find((f) => f.endsWith('.json.gz'));
  ok(Boolean(gz), `daily copy written, compressed: ${gz} ${(fs.statSync(path.join(data, 'backups', gz)).size / 1e6).toFixed(1)} MB (store ${mb.toFixed(1)} MB)`);
  const rss = Number((server.log.match(/rss (\d+)/) ?? [])[1]) || null;
  console.log(`\n  All ${passed} checks passed.${rss ? ` Memory ${rss} MB.` : ''}\n`);
} catch (e) {
  console.error(`\n  ${e.message}\n\n--- server log (tail) ---\n${server.log.split('\n').slice(-20).join('\n')}`);
  process.exitCode = 1;
} finally {
  server.kill();
  await sleep(700);
  try {
    fs.rmSync(work, { recursive: true, force: true, maxRetries: 3 });
  } catch {}
}
