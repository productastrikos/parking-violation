/**
 * End-to-end test of the automatic USB handover, laptop side — `npm run test:dock`.
 *
 * Starts the Hub server on a scratch data folder with a stand-in adb
 * (fake-adb.mjs) that "plugs in" a SUNMI V3e, then plays the app exactly as
 * src/guard/cable/dock.ts does: hello + HMAC check, pack, tickets with photos
 * and a fine, a repeat (must be a duplicate), a patrol report, done. Then it
 * checks, as the supervisor, that the dashboard has the ticket, the fine, the
 * handover log — and that a wrong key, an unplugged cable and an uninstalled
 * app behave. Exits non-zero on the first failure.
 */
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..', '..');
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'pp-dock-'));
const adbDir = path.join(work, 'adb');
fs.mkdirSync(adbDir);
const PORT = 4300 + Math.floor(Math.random() * 500);
const base = `http://127.0.0.1:${PORT}`;
let passed = 0;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function ok(cond, what) {
  if (!cond) throw new Error(`FAILED: ${what}`);
  passed += 1;
  console.log(`  ok  ${what}`);
}
async function until(fn, what, ms = 15_000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const v = await fn();
    if (v) return v;
    await sleep(200);
  }
  throw new Error(`FAILED: timed out waiting for ${what}`);
}
async function api(method, p, { body, token, key } = {}) {
  const r = await fetch(base + p, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(key ? { 'x-dock-key': key } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await r.text();
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    data = text;
  }
  return { status: r.status, data };
}

const server = spawn(process.execPath, [path.join(root, 'server', 'index.js')], {
  env: { ...process.env, PORT: String(PORT), HOST: '127.0.0.1', DATA_DIR: path.join(work, 'data'), ADB_PATH: path.join(root, 'scripts', 'test', 'fake-adb.mjs'), FAKE_ADB_DIR: adbDir, HUB_NAME: 'Test Hub', OPEN_BROWSER: '0', WEB_DIR: '', PP_DOCK_RESYNC_MS: '4000' },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let serverLog = '';
server.stdout.on('data', (d) => (serverLog += d));
server.stderr.on('data', (d) => (serverLog += d));

try {
  await until(async () => (await api('GET', '/api/health').catch(() => ({}))).status === 200, 'the server');
  await until(() => serverLog.includes('[dock] watching USB'), 'the dock to start');
  ok(true, 'Hub started and is watching USB');

  const login = await api('POST', '/api/auth/login', { body: { username: 'supervisor', password: 'Astrikos2026' } });
  const token = login.data.token;
  ok(Boolean(token), 'supervisor signed in');

  // ── plug in an unauthorised device first: the dashboard must say "tap Allow"
  fs.writeFileSync(path.join(adbDir, 'connected'), 'unauthorized');
  const unauth = await until(async () => (await api('GET', '/api/dock', { token })).data.devices?.find((d) => d.phase === 'unauthorized'), 'unauthorised device');
  ok(/Allow/.test(unauth.message), 'unauthorised device asks the guard to tap Allow');

  // ── now authorised: the Hub links the cable and wakes the app with a key
  fs.writeFileSync(path.join(adbDir, 'connected'), 'device');
  const dock = await until(() => fs.existsSync(path.join(adbDir, 'dock.json')) && JSON.parse(fs.readFileSync(path.join(adbDir, 'dock.json'), 'utf8')), 'the dock key broadcast');
  ok(/^[0-9a-f]{64}$/.test(dock.key) && dock.port === 4357, 'dock key (64 hex) and device port 4357 sent to the app');
  const calls = await until(() => {
    const c = fs.readFileSync(path.join(adbDir, 'calls.log'), 'utf8');
    return c.includes('am start') && c;
  }, 'am start');
  ok(calls.includes(`reverse tcp:4357 tcp:${PORT}`), 'adb reverse maps the device port to the Hub');
  ok(calls.includes('am start -n xyz.astrikos.parkpatrol/.MainActivity'), 'the app is brought to the front');
  const waking = (await api('GET', '/api/dock', { token })).data.devices[0];
  ok(waking.phase === 'waking' && waking.manufacturer === 'SUNMI' && waking.model === 'V3e', 'dashboard shows the SUNMI V3e waking');

  // ── security: a wrong key is refused
  const bad = await api('POST', '/api/dock/device/hello', { key: 'f'.repeat(64), body: { nonce: 'x'.repeat(32) } });
  ok(bad.status === 401, 'a wrong dock key is refused (401)');

  // ── 1. hello — the Hub must prove it holds the key
  const nonce = crypto.randomBytes(24).toString('hex');
  // The device's notice-signing key (as src/guard/offline/noticeSign.ts makes it with WebCrypto).
  const signKey = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const pubJwk = signKey.publicKey.export({ format: 'jwk' });
  const hi = await api('POST', '/api/dock/device/hello', {
    key: dock.key,
    body: { nonce, deviceId: 'dev-v3e-1', label: 'Gate 2 V3e', appVersion: '1.2 · test', guard: { id: 'guard1', name: 'Test Guard' }, waiting: { tickets: 1, patrols: 1 }, health: { storageFree: 2.5e9, storageTotal: 16e9, batteryPct: 64, batteryTempC: 47.5, charging: true, tickets: 12, archived: 11, junk: 'x' }, noticeKey: { kid: 'DE7F3E01', jwk: pubJwk } },
  });
  const expect = crypto.createHmac('sha256', Buffer.from(dock.key, 'hex')).update(nonce).digest('hex');
  ok(hi.status === 200 && hi.data.proof === expect, 'Hub answers the challenge with the right HMAC proof');
  ok(hi.data.hub === 'Test Hub', 'Hub names itself');

  // ── 2. pack
  const pack = await api('GET', '/api/dock/device/pack', { key: dock.key });
  ok(pack.status === 200 && pack.data.fines?.schedule && typeof pack.data.routes === 'object', 'pack carries the fine schedule and routes');
  ok(Array.isArray(pack.data.watchlist) && Array.isArray(pack.data.exempt), 'pack carries the watch list and the exempt list');

  // ── plate lists set on the dashboard reach the device
  const addEx = await api('POST', '/api/plate-lists/exempt', { token, body: { emirate: 'AD', code: '5', number: '777', reason: 'Staff permit 12' } });
  ok(addEx.status === 201 && addEx.data.key === 'AD|5|777', 'supervisor adds an exempt plate');
  const imp = await api('POST', '/api/plate-lists/watch/import', { token, body: { csv: ['emirate,code,number,reason,until', 'DXB,A,27654,Towing order,2099-12-31', 'AD 16 4471,Reported abandoned', 'nonsense line', 'AD,1,9,Expired,2000-01-01'].join('\n') } });
  ok(imp.status === 200 && imp.data.added === 3 && imp.data.skipped.length === 1, 'CSV import: 3 plates added, 1 unreadable line reported');
  const pack2 = (await api('GET', '/api/dock/device/pack', { key: dock.key })).data;
  ok(pack2.exempt.some((e) => e.key === 'AD|5|777' && e.reason === 'Staff permit 12'), 'the exempt plate goes to the device');
  ok(pack2.watchlist.some((w) => w.key === 'DXB|A|27654' && w.listed === 'Towing order') && pack2.watchlist.some((w) => w.key === 'AD|16|4471'), 'watch-list plates go to the device, with their reason');
  ok(!pack2.watchlist.some((w) => w.key === 'AD|1|9'), 'an expired entry is not sent');
  const del = await api('DELETE', '/api/plate-lists/exempt/' + encodeURIComponent('AD|5|777'), { token });
  ok(del.status === 200 && !(await api('GET', '/api/dock/device/pack', { key: dock.key })).data.exempt.length, 'removing a plate takes it off the devices at the next plug-in');

  // ── 3. a ticket with two photos and a fine
  const jpeg = fs.readFileSync(path.join(root, 'public', 'icons', fs.readdirSync(path.join(root, 'public', 'icons')).find((f) => f.endsWith('.png')))).toString('base64'); // any small image
  const id = crypto.randomUUID();
  const now = Date.now();
  const notice = { ref: 'PN-TEST-1', issuedAt: now, dueAt: now + 30 * 864e5, observedAt: now - 60_000, plate: { emirate: 'AD', code: '5', number: '12345' }, typeId: 'no-parking', typeLabel: 'No parking', code: 'P01', fine: 500, areaLabel: '', landmark: 'Gate 2', gps: null, officerName: 'Test Guard', officerId: 'guard1', photos: 2, layout: { paper: 58, authority: 'X', department: 'Y', footer: 'Z', payDays: 30 }, copy: 'original' };
  const ticket = {
    payload: {
      t: 'PPCABLE1',
      ex: now,
      rec: { id, ref: 'PV-TEST-1', type: 'no-parking', severity: 'medium', plate: { emirate: 'AD', code: '5', number: '12345', source: 'ocr', confidence: 91 }, location: { areaId: '', landmark: 'Gate 2', gps: { lat: 24.45, lng: 54.38, accuracy: 6, demo: true } }, notes: 'e2e', guardId: 'guard1', guardName: 'Test Guard', deviceId: 'dev-v3e-1', deviceLabel: 'Gate 2 V3e', capturedAt: now - 60_000, capturedOffline: true },
      fine: { opId: `op-${id}`, at: now, method: 'sunmi', printer: 'SUNMI built-in', notice },
      ph: [],
    },
    photos: { vehicle: { type: 'image/png', data: jpeg }, plate: { type: 'image/png', data: jpeg } },
  };
  const types = (await api('GET', '/api/reference')).data.violationTypes;
  if (!types.some((t) => t.id === 'no-parking')) {
    ticket.payload.rec.type = types[0].id;
    notice.typeId = types[0].id;
  }
  const t1 = await api('POST', '/api/dock/device/ticket', { key: dock.key, body: ticket });
  ok(t1.status === 201 && t1.data.created === true, 'ticket stored (201 created)');
  ok(t1.data.violation.photos.length === 2, 'both photos stored');
  ok(t1.data.fine?.logged === true && t1.data.fine.amount === 500, 'the fine (AED 500, printed on the SUNMI) is logged');
  const t2 = await api('POST', '/api/dock/device/ticket', { key: dock.key, body: ticket });
  ok(t2.status === 200 && t2.data.duplicate === true && t2.data.fine?.logged === false, 'the same ticket again is a duplicate, fine not counted twice');

  // ── signed notice: the laptop checks the QR text with the device's key
  const qrLines = ['PARKING PENALTY NOTICE', 'No: PV-TEST-1', 'Plate: AD 5 12345 (AD)', 'Offence: P01 No parking', 'Fine: AED 500.00', `Issued: ${new Date(now).toISOString()}`, 'Pay by: 25 Dec 2026'];
  const sign = (lines) => crypto.sign('sha256', Buffer.from(['PPN1', ...lines].join('\n')), { key: signKey.privateKey, dsaEncoding: 'ieee-p1363' }).toString('base64url');
  const qr = [...qrLines, `Verify: PPN1.DE7F3E01.${sign(qrLines)}`].join('\n');
  const vg = await api('POST', '/api/notices/verify', { token, body: { text: qr } });
  ok(vg.data.result === 'genuine' && vg.data.violation?.ref === 'PV-TEST-1', 'a signed notice checks out as genuine and matches the ticket');
  const vf = await api('POST', '/api/notices/verify', { token, body: { text: qr.replace('AED 500.00', 'AED 50.00') } });
  ok(vf.data.result === 'forged', 'a notice with a changed amount is caught');
  const vu = await api('POST', '/api/notices/verify', { token, body: { text: qr.replace('PPN1.DE7F3E01.', 'PPN1.FFFFFFFF.') } });
  ok(vu.data.result === 'unknown-device', 'a code from a device never plugged in is reported');
  const vn = await api('POST', '/api/notices/verify', { token, body: { text: qrLines.join('\n') } });
  ok(vn.data.result === 'unsigned', 'an unsigned (older) notice is reported as unsigned');

  // ── 4. patrol report
  const rep = { id: crypto.randomUUID(), routeId: 'rt-x', routeName: 'Test route', guardId: 'guard1', guardName: 'Test Guard', date: new Date().toISOString().slice(0, 10), startedAt: now - 3600_000, finishedAt: now, total: 3, visits: [{ cp: 0, at: now - 3000_000, how: 'gps' }] };
  const pr = await api('POST', '/api/dock/device/patrol', { key: dock.key, body: { rep } });
  ok(pr.status === 201 || pr.status === 200, 'patrol report stored');

  // ── 5. done
  const done = await api('POST', '/api/dock/device/done', { key: dock.key, body: { archived: 1, failed: 0 } });
  ok(done.status === 200, 'handover finished');

  const st = (await api('GET', '/api/dock', { token })).data;
  const dev = st.devices[0];
  ok(dev.phase === 'done' && dev.last.created === 1 && dev.last.duplicate === 1 && dev.last.patrols === 1, 'dashboard device card: 1 new, 1 already here, 1 patrol, done');
  ok(dev.guard?.name === 'Test Guard' && dev.label === 'Gate 2 V3e', 'dashboard shows whose device it is');
  ok(dev.health?.batteryTempC === 47.5 && dev.health.storageTotal === 16e9 && dev.health.tickets === 12 && !('junk' in dev.health), 'device health (storage, battery, tickets kept) reaches the dashboard, unknown fields dropped');
  ok(st.handovers[0]?.result === 'ok' && st.handovers[0].sent === 1, 'handover log has the connection');

  const v = (await api('GET', `/api/violations/${id}`, { token })).data.violation;
  ok(v?.via === 'cable' && v.history.some((h) => /plugged in/.test(h.note ?? '')), 'ticket is on the dashboard, marked as received over the cable');
  ok((v.notices ?? []).length === 1, 'exactly one notice on the ticket');

  // ── left on the cable: a quiet re-check after a while — no app to the front, no log row when nothing is new
  const startsBefore = (fs.readFileSync(path.join(adbDir, 'calls.log'), 'utf8').match(/am start/g) ?? []).length;
  fs.rmSync(path.join(adbDir, 'dock.json'));
  const quiet = await until(() => fs.existsSync(path.join(adbDir, 'dock.json')) && JSON.parse(fs.readFileSync(path.join(adbDir, 'dock.json'), 'utf8')), 'the quiet re-check', 20_000);
  await sleep(500);
  const startsAfter = (fs.readFileSync(path.join(adbDir, 'calls.log'), 'utf8').match(/am start/g) ?? []).length;
  ok(quiet.key !== dock.key && startsAfter === startsBefore, 'a device left on the cable is re-checked quietly (new key, app not brought to the front)');
  const qn = crypto.randomBytes(24).toString('hex');
  const qh = await api('POST', '/api/dock/device/hello', { key: quiet.key, body: { nonce: qn, deviceId: 'dev-v3e-1', label: 'Gate 2 V3e', guard: { id: 'guard1', name: 'Test Guard' }, waiting: { tickets: 0, patrols: 0 } } });
  await api('POST', '/api/dock/device/done', { key: quiet.key, body: { archived: 0, failed: 0 } });
  const st2 = (await api('GET', '/api/dock', { token })).data;
  ok(qh.status === 200 && st2.devices[0].phase === 'done' && st2.handovers.length === st.handovers.length, 'a re-check with nothing new changes nothing on the dashboard and adds no log row');

  // ── Sync now (dashboard button) issues a fresh key; the old one stops working
  fs.rmSync(path.join(adbDir, 'dock.json'));
  const resync = await api('POST', '/api/dock/FAKEV3E001/sync', { token });
  ok(resync.status === 200, 'Sync now accepted');
  const dock2 = await until(() => fs.existsSync(path.join(adbDir, 'dock.json')) && JSON.parse(fs.readFileSync(path.join(adbDir, 'dock.json'), 'utf8')), 'a new key');
  ok(dock2.key !== dock.key, 'Sync now sends a new key');
  ok((await api('GET', '/api/dock/device/pack', { key: dock.key })).status === 401, 'the old key no longer works');

  // ── unplug
  fs.rmSync(path.join(adbDir, 'connected'));
  await until(async () => (await api('GET', '/api/dock', { token })).data.devices.length === 0, 'the device to disappear');
  ok(true, 'unplugged device leaves the list');
  ok((await api('GET', '/api/dock/device/pack', { key: dock2.key })).status === 401, 'keys die with the cable');

  // ── a device without the app
  fs.writeFileSync(path.join(adbDir, 'no-app'), '');
  fs.writeFileSync(path.join(adbDir, 'connected'), 'device');
  const noApp = await until(async () => (await api('GET', '/api/dock', { token })).data.devices.find((d) => d.phase === 'no-app'), 'no-app state');
  ok(/not installed/.test(noApp.message), 'a device without Park Patrol is reported (Install app offered)');

  // ── automatic off
  fs.rmSync(path.join(adbDir, 'connected'));
  fs.rmSync(path.join(adbDir, 'no-app'));
  await until(async () => (await api('GET', '/api/dock', { token })).data.devices.length === 0, 'unplug');
  await api('POST', '/api/dock/auto', { token, body: { on: false } });
  fs.rmSync(path.join(adbDir, 'dock.json'), { force: true });
  fs.writeFileSync(path.join(adbDir, 'connected'), 'device');
  const ready = await until(async () => (await api('GET', '/api/dock', { token })).data.devices.find((d) => d.phase === 'ready'), 'ready (manual) state');
  ok(ready && !fs.existsSync(path.join(adbDir, 'dock.json')), 'with Automatic off, plugging in does not start a handover');

  console.log(`\n  All ${passed} checks passed.\n`);
} catch (e) {
  console.error(`\n  ${e.message}\n\n--- server log ---\n${serverLog.slice(-3000)}`);
  process.exitCode = 1;
} finally {
  server.kill();
  await sleep(300);
  fs.rmSync(work, { recursive: true, force: true });
}
