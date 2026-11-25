/**
 * The USB dock — automatic handover the moment a guard's device is plugged
 * into this laptop (the "Hub"). No Wi-Fi, no internet: the cable is the link.
 *
 * How it works (Android, incl. SUNMI handhelds):
 *
 *   1. WATCH   Every 2 s `adb devices` lists what is plugged in (adb = Google's
 *              Android Debug Bridge, shipped inside the laptop package).
 *   2. LINK    For a new device: `adb reverse tcp:4357 tcp:<hub port>` — on the
 *              device, 127.0.0.1:4357 now reaches THIS laptop through the cable.
 *   3. WAKE    A one-time dock key goes to the app in a broadcast that only the
 *              computer can send (the receiver needs android.permission.DUMP,
 *              which adb's shell has and no app can get), then the app is
 *              brought to the front.
 *   4. SYNC    The app proves it is talking to the laptop that sent the key
 *              (HMAC challenge), posts each ticket + photos and patrol report,
 *              gets the fines and patrol routes back, and archives each ticket
 *              the laptop confirmed. Nothing is deleted on the device.
 *
 * Needs, once per device: Developer options → USB debugging on, and "Allow USB
 * debugging" accepted for this laptop (tick "Always allow").
 *
 * This module owns the device list and the dock keys; server/index.js wires
 * the HTTP routes and pushes every change to the dashboards (Socket.IO).
 */
import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const APP_ID = 'xyz.astrikos.parkpatrol';
const RECEIVER = `${APP_ID}/.DockReceiver`;
const ACTIVITY = `${APP_ID}/.MainActivity`;
const DOCK_ACTION = `${APP_ID}.DOCK`;
/** The port the app calls on the device side of the cable (mapped to the Hub's real port). */
export const DEVICE_PORT = 4357;
const POLL_MS = 2000;
const WAKE_TIMEOUT_MS = 60_000;
/** A device left on the cable (charging) is checked again this often for tickets recorded since. */
const RESYNC_MS = Number(process.env.PP_DOCK_RESYNC_MS) || 5 * 60_000;
const KEY_TTL_MS = 30 * 60_000;

const here = import.meta.dirname;
const exe = process.platform === 'win32' ? 'adb.exe' : 'adb';

/** Where adb may be: set by the launcher, inside the laptop package, an Android SDK, or on PATH. */
function adbCandidates() {
  const sdk = process.env.ANDROID_HOME || process.env.ANDROID_SDK_ROOT;
  return [
    process.env.ADB_PATH,
    path.resolve(here, '..', '..', '..', 'runtime', 'platform-tools', exe), // packaged: <pkg>/app/server/lib → <pkg>/runtime
    path.resolve(here, '..', '..', 'runtime', 'platform-tools', exe),
    sdk && path.join(sdk, 'platform-tools', exe),
    process.platform === 'win32' && process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Android', 'Sdk', 'platform-tools', exe),
    process.platform === 'darwin' && process.env.HOME && path.join(process.env.HOME, 'Library', 'Android', 'sdk', 'platform-tools', exe),
    process.platform === 'linux' && process.env.HOME && path.join(process.env.HOME, 'Android', 'Sdk', 'platform-tools', exe),
  ].filter(Boolean);
}

/** The APK the Hub installs on a device that does not have the app yet. */
function apkCandidates() {
  return [
    process.env.PP_APK,
    path.resolve(here, '..', '..', '..', '..', 'Android', 'ParkPatrol.apk'), // packaged: <zip>/Laptop - X/app/server/lib → <zip>/Android
    path.resolve(here, '..', '..', '..', 'Android', 'ParkPatrol.apk'),
    path.resolve(here, '..', '..', 'release', 'ParkPatrol.apk'), // running from the repository
  ].filter(Boolean);
}
export const apkPath = () => apkCandidates().find((p) => fs.existsSync(p)) ?? null;

const run = (bin, args, { timeout = 15_000, maxBuffer = 4 * 1024 * 1024 } = {}) =>
  new Promise((resolve, reject) => {
    // A .mjs "adb" is the stand-in used by the automated test (scripts/test/fake-adb.mjs).
    if (/\.m?js$/i.test(bin)) [bin, args] = [process.execPath, [bin, ...args]];
    execFile(bin, args, { timeout, maxBuffer, windowsHide: true }, (err, stdout, stderr) => {
      if (err) {
        err.stdout = String(stdout ?? '');
        err.stderr = String(stderr ?? '');
        return reject(err);
      }
      resolve(String(stdout ?? ''));
    });
  });

/* ── state ──────────────────────────────────────────────────────────────── */
/** serial → device row shown on the dashboard. */
const devices = new Map();
/** dock key → { serial, at } */
const keys = new Map();
let adb = { found: false, path: null, version: null, error: null };
let options = { hubName: 'Park Patrol Hub', hubPort: 4357, getAuto: () => true, emit: () => {}, onHandover: () => {} };
let pollTimer = null;
let polling = false;

const publicRow = (d) => ({
  serial: d.serial,
  state: d.state,
  phase: d.phase,
  message: d.message,
  model: d.model,
  manufacturer: d.manufacturer,
  android: d.android,
  appInstalled: d.appInstalled,
  appVersion: d.appVersion,
  label: d.label,
  guard: d.guard,
  waiting: d.waiting,
  health: d.health ?? null,
  progress: d.progress,
  last: d.last,
  connectedAt: d.connectedAt,
});
export const status = () => ({
  adb: { found: adb.found, version: adb.version, error: adb.error },
  apk: Boolean(apkPath()),
  auto: options.getAuto(),
  devices: [...devices.values()].map(publicRow),
});
const changed = (d) => options.emit('dock:device', { device: d ? publicRow(d) : null, status: status() });
function set(d, patch) {
  Object.assign(d, patch);
  changed(d);
}

/* ── adb ────────────────────────────────────────────────────────────────── */
async function locateAdb() {
  for (const c of adbCandidates()) {
    if (c.includes(path.sep) && !fs.existsSync(c)) continue;
    try {
      const v = await run(c, ['version'], { timeout: 8000 });
      adb = { found: true, path: c, version: (v.match(/version ([\d.]+)/) ?? [])[1] ?? 'unknown', error: null };
      return true;
    } catch {
      /* next */
    }
  }
  try {
    const v = await run(exe, ['version'], { timeout: 8000 });
    adb = { found: true, path: exe, version: (v.match(/version ([\d.]+)/) ?? [])[1] ?? 'unknown', error: null };
    return true;
  } catch {
    adb = { found: false, path: null, version: null, error: 'USB tools (adb) not found — automatic handover is off. Use "Receive from phone" instead.' };
    return false;
  }
}
const adbRun = (args, o) => run(adb.path, args, o);
const shell = (serial, cmd, o) => adbRun(['-s', serial, 'shell', ...cmd], o);

function parseDevices(out) {
  const list = [];
  for (const line of out.split(/\r?\n/).slice(1)) {
    const t = line.trim();
    if (!t || t.startsWith('*')) continue;
    const [serial, state, ...rest] = t.split(/\s+/);
    if (!serial || !state) continue;
    const props = Object.fromEntries(rest.map((kv) => kv.split(':')).filter((p) => p.length === 2));
    list.push({ serial, state, model: props.model?.replace(/_/g, ' ') ?? null });
  }
  return list;
}

async function inspect(d) {
  set(d, { phase: 'checking', message: 'Reading the device…' });
  try {
    const props = await shell(d.serial, ['getprop ro.product.manufacturer; getprop ro.product.model; getprop ro.build.version.release'], { timeout: 10_000 });
    const [manufacturer, model, android] = props.split(/\r?\n/).map((s) => s.trim());
    const pkg = await shell(d.serial, ['dumpsys', 'package', APP_ID], { timeout: 15_000 }).catch(() => '');
    const appVersion = (pkg.match(/versionName=([^\s]+)/) ?? [])[1] ?? null;
    const appInstalled = /versionName=/.test(pkg);
    set(d, { manufacturer: manufacturer || null, model: model || d.model, android: android || null, appInstalled, appVersion });
    if (!appInstalled) return set(d, { phase: 'no-app', message: 'Park Patrol is not installed on this device' });
    if (options.getAuto()) await wake(d);
    else set(d, { phase: 'ready', message: 'Connected — press Sync now (automatic handover is off)' });
  } catch (e) {
    set(d, { phase: 'error', message: `Could not read the device: ${shortErr(e)}` });
  }
}

const shortErr = (e) => (e?.stderr || e?.message || String(e)).split(/\r?\n/).filter(Boolean).slice(-1)[0]?.slice(0, 160) ?? 'error';

/**
 * Link the cable and wake the app with a fresh dock key. `quiet` (the
 * periodic re-check of a device left on the cable) does not bring the app to
 * the front, and a quiet run that finds nothing new leaves no trace.
 */
export async function wake(dOrSerial, { quiet = false } = {}) {
  const d = typeof dOrSerial === 'string' ? devices.get(dOrSerial) : dOrSerial;
  if (!d) throw Object.assign(new Error('That device is no longer connected'), { status: 404 });
  if (d.state !== 'device') throw Object.assign(new Error('Unlock the device and allow USB debugging first'), { status: 409 });
  if (!d.appInstalled) throw Object.assign(new Error('Install Park Patrol on the device first'), { status: 409 });
  clearTimeout(d.wakeTimer);
  for (const [k, v] of keys) if (v.serial === d.serial) keys.delete(k);
  const key = crypto.randomBytes(32).toString('hex');
  keys.set(key, { serial: d.serial, at: Date.now() });
  const before = { phase: d.phase, message: d.message };
  d.quiet = quiet;
  d.lastWake = Date.now();
  if (!quiet) set(d, { phase: 'waking', message: 'Opening Park Patrol on the device…', progress: null });
  try {
    await adbRun(['-s', d.serial, 'reverse', `tcp:${DEVICE_PORT}`, `tcp:${options.hubPort}`]);
    const broadcast = ['am', 'broadcast', '-n', RECEIVER, '-a', DOCK_ACTION, '--es', 'key', key, '--ei', 'port', String(DEVICE_PORT), '--es', 'hub', `'${String(options.hubName).replace(/[^A-Za-z0-9 ._-]/g, '').slice(0, 40) || 'Hub'}'`]; // adb joins args into one device shell line: quote the spaces
    // A device that has just started (or an app starting cold) can take a while to take the broadcast: wait longer, try twice.
    try {
      await shell(d.serial, broadcast, { timeout: 45_000 });
    } catch (first) {
      console.warn(`[dock] ${d.serial}: wake broadcast failed once, retrying — ${shortErr(first)}`);
      await shell(d.serial, broadcast, { timeout: 45_000 });
    }
    if (!quiet) await shell(d.serial, ['am', 'start', '-n', ACTIVITY, '-a', DOCK_ACTION]).catch(() => {});
  } catch (e) {
    keys.delete(key);
    console.warn(`[dock] ${d.serial}: could not wake the app — ${e?.stderr || e?.message}`);
    if (quiet) return;
    return set(d, { phase: 'error', message: `Could not reach the app: ${shortErr(e)}. Press Sync now to try again.` });
  }
  d.wakeTimer = setTimeout(() => {
    if (devices.get(d.serial) !== d) return;
    if (quiet) {
      if (d.phase === 'syncing') return; // it answered and is still going
      if (d.phase !== before.phase) set(d, before); // app closed: try again at the next re-check
      return;
    }
    if (d.phase === 'waking') set(d, { phase: 'error', message: 'The app did not answer. Unlock the device, open Park Patrol, then press Sync now.' });
  }, WAKE_TIMEOUT_MS);
}

export async function install(serial) {
  const d = devices.get(serial);
  if (!d || d.state !== 'device') throw Object.assign(new Error('That device is not connected (or USB debugging is not allowed yet)'), { status: 409 });
  const apk = apkPath();
  if (!apk) throw Object.assign(new Error('The app file (ParkPatrol.apk) is not in this laptop package'), { status: 404 });
  set(d, { phase: 'installing', message: 'Installing Park Patrol… (accept any prompt on the device)' });
  try {
    await adbRun(['-s', serial, 'install', '-r', apk], { timeout: 180_000 });
  } catch (e) {
    set(d, { phase: 'error', message: `Install failed: ${shortErr(e)}` });
    throw Object.assign(new Error(`Install failed: ${shortErr(e)}`), { status: 500 });
  }
  await inspect(d);
}

async function poll() {
  if (polling || !adb.found) return;
  polling = true;
  try {
    const seen = new Set();
    for (const p of parseDevices(await adbRun(['devices', '-l'], { timeout: 8000 }))) {
      if (/^emulator-/.test(p.serial) && process.env.PP_DOCK_EMULATORS !== '1') continue;
      seen.add(p.serial);
      let d = devices.get(p.serial);
      if (!d) {
        d = { serial: p.serial, state: p.state, model: p.model, connectedAt: Date.now(), phase: 'new', message: '', waiting: null, progress: null, last: null, guard: null, label: null };
        devices.set(p.serial, d);
      }
      if (d.state !== p.state || d.phase === 'new') {
        d.state = p.state;
        if (p.state === 'device') void inspect(d);
        else if (p.state === 'unauthorized') set(d, { phase: 'unauthorized', message: 'Unlock the device and tap "Allow" on "Allow USB debugging?" (tick "Always allow from this computer")' });
        else if (p.state === 'no permissions') set(d, { phase: 'error', message: 'This computer has no permission to use the device over USB (Linux: run "Install USB access" once)' });
        else set(d, { phase: 'offline', message: 'Device is starting up or the cable is loose…' });
      }
    }
    // Left on the cable (charging): pick up tickets recorded since the last handover, quietly.
    if (options.getAuto())
      for (const d of devices.values())
        if (d.state === 'device' && d.appInstalled && (d.phase === 'done' || d.phase === 'warning') && Date.now() - (d.lastWake ?? 0) > RESYNC_MS) void wake(d, { quiet: true }).catch(() => {});
    for (const [serial, d] of devices) {
      if (seen.has(serial)) continue;
      clearTimeout(d.wakeTimer);
      if (d.phase === 'syncing') options.onHandover({ ...handoverOf(d), result: 'interrupted', note: 'Cable unplugged during the handover — the rest go at the next connection' });
      devices.delete(serial);
      for (const [k, v] of keys) if (v.serial === serial) keys.delete(k);
      options.emit('dock:device', { device: null, removed: serial, status: status() });
    }
  } catch (e) {
    // adb server restarting, or killed by another tool — try again next tick
    if (/not found|ENOENT/.test(String(e?.message))) adb.found = false;
  } finally {
    polling = false;
  }
}

export async function start(opts) {
  options = { ...options, ...opts };
  if (process.env.PP_DOCK === '0') {
    adb = { found: false, path: null, version: null, error: 'Automatic USB handover is switched off (PP_DOCK=0)' };
    return;
  }
  if (!(await locateAdb())) {
    console.log('[dock] adb not found — automatic USB handover is off (the manual "Receive from phone" still works)');
    return;
  }
  await adbRun(['start-server'], { timeout: 20_000 }).catch(() => {});
  console.log(`[dock] watching USB for Park Patrol devices (adb ${adb.version})`);
  pollTimer = setInterval(() => void poll(), POLL_MS);
  void poll();
}

export function stop() {
  clearInterval(pollTimer);
}

/* ── the device side (called by the app through the cable) ──────────────── */
/** The device row for a valid dock key, or null. */
export function deviceForKey(key) {
  const k = keys.get(String(key || ''));
  if (!k) return null;
  if (Date.now() - k.at > KEY_TTL_MS) {
    keys.delete(key);
    return null;
  }
  return devices.get(k.serial) ?? null;
}
export const proofFor = (key, nonce) => crypto.createHmac('sha256', Buffer.from(String(key), 'hex')).update(String(nonce)).digest('hex');

const handoverOf = (d) => ({
  at: Date.now(),
  serial: d.serial,
  device: d.label || [d.manufacturer, d.model].filter(Boolean).join(' ') || d.serial,
  guard: d.guard,
  startedAt: d.progress?.startedAt ?? null,
  sent: d.progress?.created ?? 0,
  duplicate: d.progress?.duplicate ?? 0,
  failed: d.progress?.failed ?? 0,
  patrols: d.progress?.patrols ?? 0,
});

export function hello(d, info) {
  clearTimeout(d.wakeTimer);
  // A quiet re-check with nothing new: answer, but do not light up the dashboard.
  if (d.quiet && !info.waiting?.tickets && !info.waiting?.patrols) {
    d.progress = { startedAt: Date.now(), total: 0, created: 0, duplicate: 0, failed: 0, patrols: 0 };
    d.guard = info.guard ?? d.guard;
    if (info.health) set(d, { health: info.health }); // the fleet view stays current while it charges
    return;
  }
  d.quiet = false;
  set(d, {
    phase: 'syncing',
    message: info.waiting?.tickets ? `Receiving ${info.waiting.tickets} ticket${info.waiting.tickets === 1 ? '' : 's'}…` : 'Checking for new tickets…',
    label: info.label || d.label,
    guard: info.guard ?? null,
    appVersion: info.appVersion || d.appVersion,
    waiting: info.waiting ?? null,
    health: info.health ?? d.health ?? null,
    progress: { startedAt: Date.now(), total: info.waiting?.tickets ?? 0, created: 0, duplicate: 0, failed: 0, patrols: 0 },
  });
}

export function progress(d, kind) {
  const p = d.progress ?? { startedAt: Date.now(), total: 0, created: 0, duplicate: 0, failed: 0, patrols: 0 };
  p[kind] = (p[kind] ?? 0) + 1;
  const done = p.created + p.duplicate + p.failed;
  set(d, { progress: p, message: p.total ? `Receiving tickets… ${Math.min(done, p.total)} of ${p.total}` : 'Receiving…' });
}

export function finish(d, summary) {
  const p = d.progress ?? {};
  if (d.quiet) {
    d.quiet = false;
    if (!p.created && !p.duplicate && !p.failed && !p.patrols && !summary.failed) return; // nothing new: no log row
  }
  const last = { at: Date.now(), created: p.created ?? 0, duplicate: p.duplicate ?? 0, failed: (p.failed ?? 0) + (summary.failed ?? 0), patrols: p.patrols ?? 0, archived: summary.archived ?? null };
  const parts = [];
  parts.push(last.created ? `${last.created} new ticket${last.created === 1 ? '' : 's'} received` : 'No new tickets');
  if (last.duplicate) parts.push(`${last.duplicate} already here`);
  if (last.patrols) parts.push(`${last.patrols} patrol report${last.patrols === 1 ? '' : 's'}`);
  if (last.failed) parts.push(`${last.failed} could not be read`);
  set(d, { phase: last.failed ? 'warning' : 'done', message: `${parts.join(' · ')}. You can unplug the device.`, last });
  options.onHandover({ ...handoverOf(d), result: last.failed ? 'partial' : 'ok', archived: summary.archived ?? null });
}
