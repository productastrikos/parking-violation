/**
 * The laptop's "Back up to USB drive" and disk status — `npm run test:backup`.
 * A throwaway Hub with a test folder standing in for the USB drive
 * (PP_BACKUP_ROOTS): back up, check the copy, back up again (only new photos
 * copied, nothing removed), and the warnings.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..', '..');
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'pp-backup-'));
const usb = path.join(work, 'USB-STICK');
fs.mkdirSync(usb);
const PORT = 4800 + Math.floor(Math.random() * 300);
const base = `http://127.0.0.1:${PORT}`;
let passed = 0;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function ok(c, what) {
  if (!c) throw new Error(`FAILED: ${what}`);
  passed += 1;
  console.log(`  ok  ${what}`);
}
async function api(method, p, { body, token } = {}) {
  const r = await fetch(base + p, { method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: r.status, data: await r.json().catch(() => null) };
}
const server = spawn(process.execPath, [path.join(root, 'server', 'index.js')], {
  env: { ...process.env, PORT: String(PORT), HOST: '127.0.0.1', DATA_DIR: path.join(work, 'data'), PP_BACKUP_ROOTS: usb, HUB_NAME: 'Backup Test', OPEN_BROWSER: '0', WEB_DIR: '', ADB_PATH: path.join(work, 'no-adb') },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let log = '';
server.stdout.on('data', (d) => (log += d));
server.stderr.on('data', (d) => (log += d));
const waitJob = async (token) => {
  for (let i = 0; i < 100; i++) {
    const j = (await api('GET', '/api/system/backup', { token })).data.job;
    if (j && j.state !== 'running') return j;
    await sleep(200);
  }
  throw new Error('FAILED: backup did not finish');
};

try {
  for (let i = 0; i < 100; i++) {
    if ((await api('GET', '/api/health').catch(() => ({}))).status === 200) break;
    await sleep(200);
  }
  const token = (await api('POST', '/api/auth/login', { body: { username: 'supervisor', password: 'Astrikos2026' } })).data.token;
  ok(Boolean(token), 'supervisor signed in');

  // A photo in the data folder, as a received ticket would have.
  const uploads = path.join(work, 'data', 'uploads');
  fs.mkdirSync(uploads, { recursive: true });
  fs.writeFileSync(path.join(uploads, 'photo-1.jpg'), Buffer.alloc(5000, 1));

  const st = (await api('GET', '/api/system/storage', { token })).data;
  ok(st.disk.total > 0 && st.disk.free > 0, 'the laptop reports its disk space');
  ok(st.drives.some((d) => d.root === usb), 'the USB drive is offered as a backup target');
  ok(st.warnings.some((w) => /No backup/.test(w)), 'warns that there has been no backup yet');

  const bad = await api('POST', '/api/system/backup', { token, body: { root: path.join(work, 'elsewhere') } });
  ok(bad.status === 400, 'a folder that is not an offered drive is refused');

  ok((await api('POST', '/api/system/backup', { token, body: { root: usb } })).status === 202, 'backup started');
  const j1 = await waitJob(token);
  ok(j1.state === 'done' && j1.result.tickets > 100 && j1.result.newPhotos === 1, `backup done: ${j1.result?.tickets} tickets, 1 photo`);
  const dest = path.join(usb, 'ParkPatrol-Backups', 'Backup Test');
  const stores = fs.readdirSync(dest).filter((f) => /^store-.*\.json$/.test(f));
  ok(stores.length === 1 && JSON.parse(fs.readFileSync(path.join(dest, stores[0]), 'utf8')).violations.length === j1.result.tickets, 'the copy on the drive reads back with every ticket');
  ok(fs.existsSync(path.join(dest, 'uploads', 'photo-1.jpg')), 'the photo is on the drive');

  // Second backup a minute later: only the new photo is copied; earlier copies stay.
  fs.writeFileSync(path.join(uploads, 'photo-2.jpg'), Buffer.alloc(7000, 2));
  await sleep(61_000 - (Date.now() % 60_000) + 200); // a new minute → a new store copy name
  await api('POST', '/api/system/backup', { token, body: { root: usb } });
  const j2 = await waitJob(token);
  ok(j2.state === 'done' && j2.result.newPhotos === 1 && j2.result.photos === 2, 'second backup copies only the new photo');
  ok(fs.readdirSync(dest).filter((f) => /^store-.*\.json$/.test(f)).length === 2, 'every backup keeps its own copy — nothing on the drive is removed');

  const st2 = (await api('GET', '/api/system/storage', { token })).data;
  ok(st2.lastBackup?.tickets === j2.result.tickets && !st2.warnings.some((w) => /backup/i.test(w)), 'last backup recorded; the backup warning is gone');
  console.log(`\n  All ${passed} checks passed.\n`);
} catch (e) {
  console.error(`\n  ${e.message}\n\n--- server log ---\n${log}`);
  process.exitCode = 1;
} finally {
  server.kill();
  await sleep(500);
  fs.rmSync(work, { recursive: true, force: true, maxRetries: 3 });
}
