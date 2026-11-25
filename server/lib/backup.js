/**
 * The laptop's data: free disk space, and a backup to a USB drive.
 *
 * Nothing on the laptop is ever removed by age, so the data folder only grows
 * (about 1 MB per ticket with photos). Two protections:
 *   • disk space — the dashboard warns at 85 % used or under 5 GB free;
 *   • "Back up to USB drive" — copies the data to a drive the supervisor picks:
 *       <drive>/ParkPatrol-Backups/<hub>/store-<date-time>.json   (every backup)
 *       <drive>/ParkPatrol-Backups/<hub>/backups/…                (the daily copies)
 *       <drive>/ParkPatrol-Backups/<hub>/uploads/…                (photos: only new ones are copied)
 *     then reads the copy back and checks it. Nothing is ever deleted on the drive.
 *
 * Drives: Windows lists its drives (USB sticks and USB disks), macOS /Volumes,
 * Linux /media/<user>, /run/media/<user> and /mnt — never the drive that
 * holds the data itself.
 */
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const WARN_USED = 0.85;
const WARN_FREE = 5 * 1024 ** 3;

function statfs(p) {
  try {
    const s = fs.statfsSync(p);
    return { free: s.bavail * s.bsize, total: s.blocks * s.bsize };
  } catch {
    return null;
  }
}

/* The size of the data folder, cached (thousands of photos: not on every request). */
let sizeCache = { at: 0, bytes: 0, files: 0 };
function folderSize(dir) {
  let bytes = 0;
  let files = 0;
  const walk = (d) => {
    let list = [];
    try {
      list = fs.readdirSync(d, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of list) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.isFile()) {
        try {
          bytes += fs.statSync(p).size;
          files += 1;
        } catch {}
      }
    }
  };
  walk(dir);
  return { bytes, files };
}

const run = (cmd, args) =>
  new Promise((resolve) => execFile(cmd, args, { timeout: 15_000, windowsHide: true }, (err, out) => resolve(err ? '' : String(out))));

/** Drives a backup can go to: [{ root, label, free, total, removable }]. */
export async function listDrives(dataDir) {
  const dataRoot = path.parse(path.resolve(dataDir)).root.toLowerCase();
  const out = [];
  if (process.platform === 'win32') {
    const json = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', 'Get-CimInstance Win32_LogicalDisk | Where-Object { $_.DriveType -in 2,3 } | Select-Object DeviceID,VolumeName,DriveType,FreeSpace,Size | ConvertTo-Json -Compress']);
    let rows = [];
    try {
      rows = JSON.parse(json || '[]');
    } catch {}
    for (const r of Array.isArray(rows) ? rows : [rows]) {
      if (!r?.DeviceID) continue;
      const root = `${r.DeviceID}\\`;
      if (root.toLowerCase() === dataRoot) continue;
      out.push({ root, label: `${r.VolumeName || (r.DriveType === 2 ? 'USB drive' : 'Disk')} (${r.DeviceID})`, free: Number(r.FreeSpace) || 0, total: Number(r.Size) || 0, removable: r.DriveType === 2 });
    }
  } else {
    const user = os.userInfo().username;
    const parents = process.platform === 'darwin' ? ['/Volumes'] : [`/media/${user}`, `/run/media/${user}`, '/media', '/mnt'];
    const seen = new Set();
    for (const parent of parents) {
      let names = [];
      try {
        names = fs.readdirSync(parent);
      } catch {
        continue;
      }
      for (const n of names) {
        const root = path.join(parent, n);
        if (seen.has(root)) continue;
        seen.add(root);
        let real = root;
        try {
          real = fs.realpathSync(root);
          if (!fs.statSync(real).isDirectory()) continue;
        } catch {
          continue;
        }
        if (real === '/' || path.resolve(dataDir).startsWith(real + path.sep)) continue; // the system disk / the data's own disk
        const s = statfs(real);
        if (!s || !s.total) continue;
        out.push({ root, label: n, free: s.free, total: s.total, removable: true });
      }
    }
  }
  // Extra targets (a network share, or a test folder): PP_BACKUP_ROOTS, separated like PATH.
  for (const root of (process.env.PP_BACKUP_ROOTS || '').split(path.delimiter).filter(Boolean)) {
    const s = statfs(root);
    if (s) out.push({ root, label: path.basename(root) || root, free: s.free, total: s.total, removable: false });
  }
  return out;
}

export function storageStatus({ dataDir, lastBackup }) {
  const disk = statfs(dataDir) ?? { free: 0, total: 0 };
  if (Date.now() - sizeCache.at > 5 * 60_000) sizeCache = { at: Date.now(), ...folderSize(dataDir) };
  const used = disk.total ? 1 - disk.free / disk.total : 0;
  const warnings = [];
  if (disk.total && (used >= WARN_USED || disk.free < WARN_FREE)) warnings.push(`The laptop's disk is ${Math.round(used * 100)}% full (${(disk.free / 1024 ** 3).toFixed(1)} GB free). Free up space or move Park Patrol to a larger disk — tickets are never deleted by age.`);
  if (!lastBackup) warnings.push('No backup to a USB drive yet. Back up now, then at least once a week.');
  else if (Date.now() - lastBackup.at > 7 * 86_400_000) warnings.push(`Last backup to a USB drive was ${Math.floor((Date.now() - lastBackup.at) / 86_400_000)} days ago. Back up at least once a week.`);
  return { dataDir, disk: { ...disk, used }, data: { bytes: sizeCache.bytes, files: sizeCache.files }, lastBackup: lastBackup ?? null, warnings };
}

/* ── the backup job (one at a time) ─────────────────────────────────────── */
let job = null;
export const backupJob = () => job;

function copyNewFiles(src, dst, onFile) {
  let copied = 0;
  let skipped = 0;
  let bytes = 0;
  const walk = (s, d) => {
    let list = [];
    try {
      list = fs.readdirSync(s, { withFileTypes: true });
    } catch {
      return;
    }
    fs.mkdirSync(d, { recursive: true });
    for (const e of list) {
      const a = path.join(s, e.name);
      const b = path.join(d, e.name);
      if (e.isDirectory()) walk(a, b);
      else if (e.isFile()) {
        const sa = fs.statSync(a);
        let same = false;
        try {
          same = fs.statSync(b).size === sa.size;
        } catch {}
        if (same) skipped += 1;
        else {
          fs.copyFileSync(a, b);
          copied += 1;
          bytes += sa.size;
        }
        onFile?.();
      }
    }
  };
  walk(src, dst);
  return { copied, skipped, bytes };
}

/**
 * Start a backup to `root` (one of listDrives()). `flush` writes the store to
 * disk first; `done(result)` records it (store settings). Returns the job.
 */
export function startBackup({ root, dataDir, storeFile, hubName, flush, done }) {
  if (job?.state === 'running') throw Object.assign(new Error('A backup is already running'), { status: 409 });
  const safeHub = String(hubName || 'Park Patrol').replace(/[^\w .-]+/g, '_').slice(0, 60) || 'Park Patrol';
  const dest = path.join(root, 'ParkPatrol-Backups', safeHub);
  const total = folderSize(dataDir).files || 1;
  job = { state: 'running', root, dest, startedAt: Date.now(), done: 0, total, message: 'Copying…' };
  setImmediate(() => {
    try {
      flush();
      fs.mkdirSync(dest, { recursive: true });
      const stamp = new Date().toISOString().replace(/[:T]/g, '-').slice(0, 16);
      const storeCopy = path.join(dest, `store-${stamp}.json`);
      fs.copyFileSync(storeFile, storeCopy);
      job.done += 1;
      const tick = () => (job.done += 1);
      const photos = copyNewFiles(path.join(dataDir, 'uploads'), path.join(dest, 'uploads'), tick);
      copyNewFiles(path.join(dataDir, 'backups'), path.join(dest, 'backups'), tick);
      // Read the copy back: the store must parse and hold as many tickets as the original.
      const orig = JSON.parse(fs.readFileSync(storeFile, 'utf8'));
      const copy = JSON.parse(fs.readFileSync(storeCopy, 'utf8'));
      if ((copy.violations?.length ?? -1) !== (orig.violations?.length ?? -2)) throw new Error('The copy on the drive does not match — try another drive');
      const photoCount = folderSize(path.join(dataDir, 'uploads')).files;
      const photoCopies = folderSize(path.join(dest, 'uploads')).files;
      if (photoCopies < photoCount) throw new Error(`Only ${photoCopies} of ${photoCount} photos are on the drive — is it full?`);
      const result = { at: Date.now(), root, dest, tickets: copy.violations.length, photos: photoCount, newPhotos: photos.copied, bytes: photos.bytes };
      job = { ...job, state: 'done', message: `Backed up ${result.tickets} tickets and ${result.photos} photos (${result.newPhotos} new) to ${dest}`, result };
      done(result);
    } catch (e) {
      job = { ...job, state: 'error', message: e.code === 'ENOSPC' ? 'The USB drive is full — use a larger drive.' : e.message };
    }
  });
  return job;
}
