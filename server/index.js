/**
 * Park Patrol backend — ONE process, ONE port: REST API + Socket.IO share the
 * same HTTP server (deployment_context.md: backend 4357, REST and WebSocket on
 * a single nginx block). The port comes from process.env.PORT.
 *
 * The contract that makes offline capture safe:
 *
 *   1. WRITES OVER REST. A guard's phone uploads each stored violation with
 *      POST /api/violations — record JSON + photos in ONE multipart request,
 *      so a record never arrives without its evidence.
 *   2. IDEMPOTENT BY ID. The phone creates the record id (a UUID) when the
 *      guard taps Save. Uploading the same id again returns the stored record
 *      with 200 instead of creating a second one. Corrections queued on a phone
 *      carry their own op id for the same reason.
 *   3. FAN-OUT OVER THE SOCKET. After a write, the dashboard is told over
 *      Socket.IO so the record appears within a second. The socket also
 *      carries device presence and (demo or real) guard positions.
 *
 * Records are evidence: they are edited with a reason (before/after kept),
 * voided rather than deleted, and every change lands in the hash-chained audit.
 *
 * AI: the advisory engine (shared/intel.js) is deterministic and always on. A
 * language model is optional (LLM_PROVIDER / LLM_API_KEY): when configured it
 * double-checks plates from the photo and writes the advisory brief from the
 * engine's numbers. "Not configured" is a supported state.
 */
import http from 'node:http';
import path from 'node:path';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import crypto from 'node:crypto';
import express from 'express';
import cors from 'cors';
import compression from 'compression';
import multer from 'multer';
import { Server as SocketServer } from 'socket.io';

import os from 'node:os';
import * as store from './lib/store.js';
import * as dock from './lib/dock.js';
import { vision, complete, llmStatus } from './lib/llm.js';
import { VIOLATION_TYPES, SEVERITIES, EMIRATES, AREAS, CITY, STATUSES, typeById, areaById } from '../shared/catalog.js';
import { intelPack, fieldPack, plateKey, repeatOffenders } from '../shared/intel.js';
import { verifyNotice } from './lib/noticeVerify.js';
import { backupJob, listDrives, startBackup, storageStatus } from './lib/backup.js';

const PORT = Number(process.env.PORT) || 4357;
/** How the laptop is named to the guards' devices during a USB handover. */
const HUB_NAME = (process.env.HUB_NAME || os.hostname() || 'Park Patrol Hub').replace(/[^A-Za-z0-9 ._-]/g, '').slice(0, 40) || 'Park Patrol Hub';
/* The laptop ("Hub") package: this one process also serves the built web app
   (dashboard + guard app) from WEB_DIR, on the same port — no Vite, no nginx.
   HOST=127.0.0.1 keeps it on this computer (no firewall prompt); OPEN_BROWSER
   opens the dashboard once it is listening. */
const WEB_DIR = process.env.WEB_DIR ? path.resolve(process.env.WEB_DIR) : null;
const HOST = process.env.HOST || undefined;
const OPEN_BROWSER = process.env.OPEN_BROWSER === '1';
const CLOCK_SKEW_LIMIT = 2 * 60_000;
const IDS = { typeIds: VIOLATION_TYPES.map((t) => t.id), areaIds: AREAS.map((a) => a.id), emirateIds: EMIRATES.map((e) => e.id) };

store.load();

const app = express();
app.disable('x-powered-by');
/* ALLOWED_ORIGINS (comma-separated) locks the API to the web app's origin(s);
   unset, the caller's Origin is reflected — fine for a demo, and needed while
   the app is tried from LAN addresses. */
const ALLOWED = (process.env.ALLOWED_ORIGINS || '').split(',').map((s) => s.trim()).filter(Boolean);
const corsOrigin = ALLOWED.length ? (origin, cb) => cb(null, !origin || ALLOWED.includes(origin)) : true;
app.use(cors({ origin: corsOrigin }));
app.use(compression());
// The USB dock posts tickets with their photos as JSON (base64) — allow that size there only.
app.use('/api/dock/device', express.json({ limit: '40mb' }));
app.use(express.json({ limit: '1mb' }));
app.use((_req, res, next) => {
  res.set('X-Content-Type-Options', 'nosniff');
  res.set('Referrer-Policy', 'same-origin');
  next();
});
app.use('/uploads', express.static(store.UPLOAD_DIR, { maxAge: '30d', immutable: true }));

const upload = multer({
  storage: multer.diskStorage({
    destination: (_req, _file, cb) => cb(null, store.UPLOAD_DIR),
    filename: (_req, file, cb) => {
      const ext = (path.extname(file.originalname || '') || '.jpg').toLowerCase().replace(/[^.a-z0-9]/g, '');
      cb(null, `${Date.now()}-${crypto.randomBytes(4).toString('hex')}${ext}`);
    },
  }),
  limits: { fileSize: 8 * 1024 * 1024, files: 2 },
  fileFilter: (_req, file, cb) => cb(null, /^image\//.test(file.mimetype)),
});

/* ── auth ───────────────────────────────────────────────────────────────── */
const tokenOf = (req) => (req.headers.authorization || '').replace(/^Bearer\s+/i, '').trim();

function requireUser(req, res, next) {
  const user = store.userForToken(tokenOf(req));
  if (!user) return res.status(401).json({ error: 'Session expired — sign in again while online' });
  req.user = user;
  next();
}
const requireRole = (...roles) => (req, res, next) =>
  roles.includes(req.user.role) ? next() : res.status(403).json({ error: 'Not permitted for your role' });
const console_ = requireRole('supervisor', 'admin');

/* Sign-in throttle: 8 failures per user+IP in 10 minutes, then a 10-minute wait. */
const failures = new Map();
function throttled(key) {
  const f = failures.get(key);
  if (!f) return 0;
  if (Date.now() - f.first > 10 * 60_000) {
    failures.delete(key);
    return 0;
  }
  return f.count >= 8 ? Math.ceil((f.first + 10 * 60_000 - Date.now()) / 60_000) : 0;
}
function fail(key) {
  const f = failures.get(key) ?? { count: 0, first: Date.now() };
  f.count += 1;
  failures.set(key, f);
}

/* ── meta ───────────────────────────────────────────────────────────────── */
if (!WEB_DIR) app.get('/', (_req, res) => res.json({ service: 'park-patrol-api', status: 'ok', port: PORT }));
/* The phone's connectivity probe. `navigator.onLine` says "online" on any
   Wi-Fi, internet or not; only an answer from HERE means a sync can work. */
app.get('/api/health', (_req, res) => {
  res.set('Cache-Control', 'no-store');
  res.json({ ok: true, at: Date.now() });
});

app.post('/api/auth/login', (req, res) => {
  const { username, password, surface } = req.body ?? {};
  const key = `${String(username || '').toLowerCase()}|${req.ip}`;
  const wait = throttled(key);
  if (wait) return res.status(429).json({ error: `Too many attempts — try again in ${wait} min` });
  const user = store.findUser(username);
  if (!user || !store.checkPassword(password, user.passwordHash)) {
    fail(key);
    return res.status(401).json({ error: 'Wrong username or password' });
  }
  failures.delete(key);
  if (user.active === false) return res.status(403).json({ error: 'This account is deactivated — contact your supervisor' });
  if (surface === 'console' && !['supervisor', 'admin'].includes(user.role)) return res.status(403).json({ error: 'The dashboard is for supervisors and admins — guards use the Park Patrol app' });
  if (surface === 'app' && user.role === 'admin') return res.status(403).json({ error: 'Admin accounts use the dashboard, not the field app' });
  const token = store.createSession(user, { surface: surface === 'console' ? 'console' : 'app' });
  store.audit('auth.login', user, { surface });
  res.json({ token, user: store.publicUser(user) });
});

app.get('/api/auth/me', requireUser, (req, res) => res.json({ user: store.publicUser(req.user) }));
app.post('/api/auth/logout', requireUser, (req, res) => {
  store.dropSession(tokenOf(req));
  res.json({ ok: true });
});

app.get('/api/reference', (_req, res) => res.json({ violationTypes: VIOLATION_TYPES, severities: SEVERITIES, emirates: EMIRATES, areas: AREAS, city: CITY, statuses: STATUSES }));

/* ── AI: plate double-check (optional model) ────────────────────────────── */
const PLATE_SYSTEM = `You read United Arab Emirates vehicle number plates from photos for a parking-enforcement team.
A UAE plate has an emirate (Abu Dhabi, Dubai, Sharjah, Ajman, Umm Al Quwain, Ras Al Khaimah, Fujairah), a short code
(digits such as 5 or 16 in most emirates, letters such as A or BB in Dubai) and a number of 1 to 5 digits.
Read ONLY what is visible. Never guess hidden characters.
Reply with ONE JSON object and nothing else:
{"readable": true|false, "emirate": "AD|DXB|SHJ|AJM|UAQ|RAK|FUJ|OTH|null", "code": "string", "number": "digits only", "confidence": 0-100, "note": "short reason if unreadable"}`;

async function plateCheck(v) {
  const st = llmStatus();
  if (!st.ready || !st.vision) return null;
  const photo = v.photos.find((p) => p.kind === 'plate') ?? v.photos.find((p) => p.kind === 'vehicle');
  if (!photo) return null;
  const file = path.join(store.UPLOAD_DIR, path.basename(photo.url));
  if (!fs.existsSync(file)) return null;
  const dataUrl = `data:image/jpeg;base64,${fs.readFileSync(file).toString('base64')}`;
  const r = await vision({ system: PLATE_SYSTEM, prompt: 'Read the number plate in this photo.', images: [dataUrl], maxTokens: 300 });
  if (!r.ok) return store.setAi(v.id, { plateCheck: { ok: false, note: r.text, model: r.model, at: Date.now() } });
  const j = r.json ?? {};
  const read = { emirate: EMIRATES.some((e) => e.id === j.emirate) ? j.emirate : null, code: String(j.code ?? '').toUpperCase().replace(/[^A-Z0-9]/g, ''), number: String(j.number ?? '').replace(/\D/g, '') };
  const agrees = Boolean(j.readable && read.number && read.number === v.plate.number && (!read.code || !v.plate.code || read.code === v.plate.code));
  return store.setAi(v.id, { plateCheck: { ok: true, readable: Boolean(j.readable), read, agrees, confidence: Number(j.confidence) || null, note: j.note ?? null, model: r.model, label: r.label, at: Date.now() } });
}

function runPlateCheck(v) {
  void plateCheck(v)
    .then((updated) => updated && io.to('console').emit('violation:updated', { violation: updated }))
    .catch((e) => console.warn('[ai] plate check failed:', e.message));
}

app.get('/api/ai/status', requireUser, (_req, res) => res.json(llmStatus()));
app.post('/api/ai/plate-check/:id', requireUser, console_, async (req, res) => {
  const v = store.findViolation(req.params.id);
  if (!v) return res.status(404).json({ error: 'Not found' });
  const st = llmStatus();
  if (!st.ready || !st.vision) return res.status(503).json({ error: st.reason || 'No vision model configured on the server (LLM_PROVIDER / LLM_API_KEY).' });
  const updated = await plateCheck(v);
  if (!updated) return res.status(422).json({ error: 'This record has no photo to check' });
  io.to('console').emit('violation:updated', { violation: updated });
  res.json({ violation: updated });
});

/* ── violations ─────────────────────────────────────────────────────────── */
const str = (v, max = 200) => String(v ?? '').trim().slice(0, max);
const num = (v) => (v === null || v === undefined || v === '' ? null : Number.isFinite(Number(v)) ? Number(v) : null);

/**
 * Validate and store one violation from a phone — shared by the live upload
 * (POST /api/violations) and the USB-cable import (POST /api/cable/import), so
 * both treat a ticket exactly the same way. Throws httpError(400/422).
 * Returns { violation, created }; a repeat of a stored id is not an error.
 *   guard  the account that captured it (the signed-in phone user, or for a
 *          cable import the guard named on the ticket)
 *   via    'network' | 'cable'
 */
function ingestViolation({ input, files, guard, via = 'network', importedBy = null, cableNote = null }) {
  const id = str(input.id, 64);
  if (!/^[A-Za-z0-9-]{8,64}$/.test(id)) throw store.httpError(400, 'Missing record id');

  // Idempotency first: a repeat of a stored record is a success, not an error.
  const existing = store.findViolation(id);
  if (existing) return { violation: existing, created: false };

  /* Validate on the server even though the app validates: retries, old app
     versions and modified clients all post here directly. */
  const type = typeById(input.type);
  const errors = [];
  if (!type) errors.push(`Unknown violation type "${input.type}"`);
  const plateNumber = str(input.plate?.number, 12).toUpperCase().replace(/[^0-9]/g, '');
  if (!plateNumber && !files.vehicle?.length) errors.push('A plate number or a vehicle photo is required');
  if (type?.id === 'other' && str(input.notes).length < 3) errors.push('"Other" needs a short description in notes');
  const capturedAtDevice = num(input.capturedAt);
  if (!capturedAtDevice) errors.push('capturedAt is required');
  const areaId = str(input.location?.areaId, 40);
  if (areaId && !areaById(areaId)) errors.push(`Unknown area "${areaId}"`);
  if (errors.length) throw store.httpError(422, errors.join('; '));

  /* Phone clocks can be wrong. sentAt is the phone's clock at upload; the
     difference to ours is that phone's error, applied to the capture time.
     A cable import has no live sentAt, so its capture time is the phone's own. */
  const receivedAt = Date.now();
  const sentAt = num(input.sentAt) ?? receivedAt;
  const skew = receivedAt - sentAt;
  const capturedAt = Math.abs(skew) > CLOCK_SKEW_LIMIT ? capturedAtDevice + skew : capturedAtDevice;

  const gps = input.location?.gps;
  const photos = [];
  if (files.vehicle?.[0]) photos.push({ kind: 'vehicle', url: `/uploads/${files.vehicle[0].filename}` });
  if (files.plate?.[0]) photos.push({ kind: 'plate', url: `/uploads/${files.plate[0].filename}` });

  const violation = {
    id,
    ref: str(input.ref, 40) || `PV-${id.slice(0, 8).toUpperCase()}`,
    type: type.id,
    severity: SEVERITIES.some((s) => s.id === input.severity) ? input.severity : type.severity,
    plate: {
      emirate: EMIRATES.some((e) => e.id === input.plate?.emirate) ? input.plate.emirate : 'AD',
      code: str(input.plate?.code, 4).toUpperCase(),
      number: plateNumber,
      raw: str(input.plate?.raw, 40),
      source: input.plate?.source === 'ocr' ? 'ocr' : 'manual',
      confidence: num(input.plate?.confidence) ?? undefined,
    },
    location: {
      areaId,
      landmark: str(input.location?.landmark, 120),
      gps:
        gps && num(gps.lat) !== null && num(gps.lng) !== null
          ? { lat: num(gps.lat), lng: num(gps.lng), accuracy: num(gps.accuracy), demo: Boolean(gps.demo) }
          : null,
    },
    notes: str(input.notes, 600),
    photos,
    guardId: guard.id,
    guardName: guard.name,
    deviceId: str(input.deviceId, 64),
    deviceLabel: str(input.deviceLabel, 60),
    capturedAt,
    capturedAtDevice,
    capturedOffline: Boolean(input.capturedOffline),
    receivedAt,
    clockSkewMs: Math.abs(skew) > CLOCK_SKEW_LIMIT ? skew : 0,
    ...(via === 'cable' ? { via: 'cable' } : {}),
    status: 'new',
    edits: [],
    voided: false,
    history: [
      { at: capturedAt, by: guard.name, action: input.capturedOffline ? 'Captured on phone (offline)' : 'Captured on phone' },
      via === 'cable'
        ? { at: receivedAt, by: importedBy?.name ?? 'Laptop', action: 'Received over USB cable', note: cableNote ?? `read from the ticket picture saved on ${str(input.deviceLabel, 60) || 'the phone'}` }
        : { at: receivedAt, by: 'Server', action: 'Received and stored' },
    ],
  };

  const out = store.insertViolation(violation);
  store.audit('violation.create', importedBy ?? guard, { id: out.violation.id, ref: out.violation.ref, offline: out.violation.capturedOffline, via });
  return out;
}

app.post(
  '/api/violations',
  requireUser,
  upload.fields([{ name: 'vehicle', maxCount: 1 }, { name: 'plate', maxCount: 1 }]),
  (req, res) => {
    const files = req.files ?? {};
    const discard = () => Object.values(files).flat().forEach((f) => fs.rm(f.path, { force: true }, () => {}));
    let input;
    try {
      input = JSON.parse(req.body?.record ?? '{}');
    } catch {
      discard();
      return res.status(400).json({ error: 'record must be JSON' });
    }
    let out;
    try {
      out = ingestViolation({ input, files, guard: req.user, via: 'network' });
    } catch (e) {
      discard();
      return res.status(e.status || 500).json({ error: e.message });
    }
    const { violation: saved, created } = out;
    if (!created) {
      discard();
      return res.status(200).json({ violation: saved, duplicate: true });
    }
    if (saved.deviceId) {
      const d = store.touchDevice(saved.deviceId, { lastSync: saved.receivedAt });
      io.to('console').emit('device:status', { device: d });
    }
    io.to('console').emit('violation:created', { violation: saved, stats: store.stats() });
    res.status(201).json({ violation: saved, duplicate: false });
    runPlateCheck(saved);
  },
);

/* ── USB-cable handover (no network) ─────────────────────────────────────────
   The phone saved the ticket as a picture; the laptop's dashboard read it off
   the phone over the cable, decoded its QR code and cropped the photos back out
   (src/console/CableImport.tsx). It posts here as the signed-in supervisor.
   The fine travels with the ticket and is logged once, under the phone's own
   op id — so a later network upload of the same notice is not counted twice. */
app.post(
  '/api/cable/import',
  requireUser,
  console_,
  upload.fields([{ name: 'vehicle', maxCount: 1 }, { name: 'plate', maxCount: 1 }]),
  (req, res) => {
    const files = req.files ?? {};
    const discard = () => Object.values(files).flat().forEach((f) => fs.rm(f.path, { force: true }, () => {}));
    let p;
    try {
      p = JSON.parse(req.body?.payload ?? '{}');
    } catch {
      discard();
      return res.status(400).json({ error: 'payload must be JSON' });
    }
    if (p?.t !== 'PPCABLE1' || !p.rec) {
      discard();
      return res.status(400).json({ error: 'Not a Park Patrol ticket picture' });
    }
    let out;
    try {
      out = importCableTicket({ p, files, importedBy: req.user });
    } catch (e) {
      discard();
      return res.status(e.status || 500).json({ error: e.message });
    }
    res.status(out.created ? 201 : 200).json(out.body);
  },
);

/**
 * Store one ticket handed over by cable — shared by the dashboard's picture
 * import (above) and the automatic USB dock (/api/dock/device/ticket), so a
 * ticket is treated the same whichever way it arrived. `files` is multer's
 * shape ({ vehicle: [{ filename, path }], plate: [...] }). Throws httpError.
 */
function importCableTicket({ p, files, importedBy, cableNote }) {
  const rec = p.rec;
  // The guard named on the ticket. A phone from another deployment may carry a guard this laptop does not know — keep the ticket, say so.
  const known = store.findUser(rec.guardId);
  const guard = known ?? { id: str(rec.guardId, 40).toLowerCase() || 'unknown', name: str(rec.guardName, 80) || 'Unknown guard', role: 'guard' };

  const { sentAt: _ignored, ...input } = rec;
  const out = ingestViolation({ input, files, guard, via: 'cable', importedBy, cableNote });
  let { violation: v } = out;
  const { created } = out;
  let repaired = 0;
  if (!created) {
    // Already here. If its photo files went missing on this laptop (data folder lost or cleaned),
    // the same ticket brings them back; otherwise the new copies are not needed.
    const onDisk = (ph) => fs.existsSync(path.join(store.UPLOAD_DIR, path.basename(ph.url)));
    const photos = [...(v.photos ?? [])];
    for (const kind of ['vehicle', 'plate']) {
      const f = files[kind]?.[0];
      if (!f) continue;
      const cur = photos.findIndex((ph) => ph.kind === kind);
      if (cur === -1 || !onDisk(photos[cur])) {
        const entry = { kind, url: `/uploads/${f.filename}` };
        if (cur === -1) photos.push(entry);
        else photos[cur] = entry;
        repaired += 1;
        f.keep = true;
      }
    }
    for (const f of Object.values(files).flat()) if (!f.keep) fs.rm(f.path, { force: true }, () => {});
    if (repaired) v = store.setPhotos(v.id, photos) ?? v;
  }

  let fine = null;
  if (p.fine?.notice) {
    const already = (v.notices ?? []).some((n) => n.id === p.fine.opId);
    try {
      v = store.recordNoticePrint(
        v.id,
        { opId: p.fine.opId, at: p.fine.at, method: p.fine.method, printer: p.fine.printer, deviceId: rec.deviceId, deviceLabel: rec.deviceLabel, notice: p.fine.notice },
        guard,
        'app',
      );
      fine = { amount: p.fine.notice.fine ?? null, logged: !already };
    } catch (e) {
      fine = { amount: p.fine.notice.fine ?? null, logged: false, error: e.message };
    }
  }

  if (rec.deviceId) {
    const patch = { lastSync: Date.now(), lastCable: Date.now(), userId: guard.id, userName: guard.name };
    if (str(rec.deviceLabel, 60)) patch.label = str(rec.deviceLabel, 60);
    const d = store.touchDevice(str(rec.deviceId, 64), patch);
    io.to('console').emit('device:status', { device: d });
  }
  if (created) io.to('console').emit('violation:created', { violation: v, stats: store.stats() });
  else if (fine?.logged || repaired) emitUpdated(v);
  if (created) runPlateCheck(v);
  return { created, body: { violation: v, created, duplicate: !created, fine, guardKnown: Boolean(known), photosRestored: repaired } };
}

app.get('/api/violations', requireUser, console_, (req, res) => {
  const { status, type, guard, area, plate, limit } = req.query;
  let list = store.violations();
  if (status) list = list.filter((v) => v.status === status);
  if (type) list = list.filter((v) => v.type === type);
  if (guard) list = list.filter((v) => v.guardId === guard);
  if (area) list = list.filter((v) => v.location?.areaId === area);
  if (plate) list = list.filter((v) => plateKey(v.plate) === plate);
  list = [...list].sort((a, b) => b.receivedAt - a.receivedAt);
  res.json({ violations: list.slice(0, Math.min(Number(limit) || 2000, 5000)) });
});

/* A guard may look up their OWN records; the dashboard sees all. */
app.get('/api/violations/:id', requireUser, (req, res) => {
  const v = store.findViolation(req.params.id);
  if (!v || (req.user.role === 'guard' && v.guardId !== req.user.id)) return res.status(404).json({ error: 'Not found' });
  res.json({ violation: v });
});

const emitUpdated = (v) => {
  io.to('console').emit('violation:updated', { violation: v, stats: store.stats() });
  // Tell the guard's own phone(s): their copy shows the control room's decision (fine, void, correction).
  io.to(`guard:${v.guardId}`).emit('mine:changed', { id: v.id });
};

app.post('/api/violations/:id/status', requireUser, console_, (req, res) => {
  const { status, note } = req.body ?? {};
  if (!STATUSES.some((s) => s.id === status)) return res.status(400).json({ error: 'Unknown status' });
  const v = store.setStatus(req.params.id, status, str(note, 300), req.user);
  emitUpdated(v);
  res.json({ violation: v });
});

app.post('/api/violations/bulk-status', requireUser, console_, (req, res) => {
  const { ids, status } = req.body ?? {};
  if (!STATUSES.some((s) => s.id === status)) return res.status(400).json({ error: 'Unknown status' });
  if (!Array.isArray(ids) || !ids.length || ids.length > 500) return res.status(400).json({ error: 'Select 1–500 records' });
  const updated = [];
  for (const id of ids) {
    const v = store.findViolation(String(id));
    if (v && !v.voided && v.status !== status) updated.push(store.setStatus(v.id, status, 'bulk update', req.user));
  }
  for (const v of updated) {
    io.to('console').emit('violation:updated', { violation: v });
    io.to(`guard:${v.guardId}`).emit('mine:changed', { id: v.id });
  }
  io.to('console').emit('stats', { stats: store.stats() });
  res.json({ updated: updated.length });
});

app.patch('/api/violations/:id', requireUser, console_, (req, res) => {
  const { changes, reason } = req.body ?? {};
  const v = store.editViolation(req.params.id, changes ?? {}, reason, req.user, IDS);
  emitUpdated(v);
  res.json({ violation: v });
});

app.post('/api/violations/:id/void', requireUser, console_, (req, res) => {
  const v = store.voidViolation(req.params.id, req.body?.reason, req.user);
  emitUpdated(v);
  res.json({ violation: v });
});

app.post('/api/violations/:id/restore', requireUser, console_, (req, res) => {
  const v = store.restoreViolation(req.params.id, req.user);
  emitUpdated(v);
  res.json({ violation: v });
});

/* A guard reports their own record as a mistake (queued on the phone, retried safely by opId). */
app.post('/api/violations/:id/correction', requireUser, (req, res) => {
  const v = store.requestCorrection(req.params.id, { reason: req.body?.reason, opId: str(req.body?.opId, 64) }, req.user);
  emitUpdated(v);
  res.json({ violation: { id: v.id, status: v.status, voided: v.voided, correction: v.correction } });
});

/* A penalty notice was printed — on a guard's phone (queued offline, retried by opId) or as an office copy. */
app.post('/api/violations/:id/notice', requireUser, (req, res) => {
  const surface = req.user.role === 'guard' ? 'app' : 'dashboard';
  const v = store.recordNoticePrint(req.params.id, req.body ?? {}, req.user, surface);
  emitUpdated(v);
  res.json({ violation: surface === 'app' ? { id: v.id, status: v.status, notices: v.notices.length } : v });
});

app.post('/api/violations/:id/correction/dismiss', requireUser, console_, (req, res) => {
  const v = store.dismissCorrection(req.params.id, str(req.body?.note, 300), req.user);
  emitUpdated(v);
  res.json({ violation: v });
});

/* Fine schedule: everyone signed in reads it (phones cache it for offline); supervisors and admins change it. */
app.get('/api/fines', requireUser, (_req, res) => res.json(store.fines()));
app.put('/api/fines', requireUser, console_, (req, res) => {
  const f = store.updateFines(req.body?.changes, req.body?.reason, req.user);
  io.emit('fines:changed', { fines: f }); // dashboards and phones pick up the new amounts at once
  res.json(f);
});

/* ── patrol routes (dashboard) and patrol reports (phones) ─────────────────
   Routes reach an offline phone as a QR code shown on the dashboard; online
   phones also get theirs in the field pack. Reports come back over the USB
   cable (a picture, POST /api/cable/patrol) or, online, straight here. */
const routesChanged = (guardId) => {
  io.to('console').emit('routes:changed', {});
  if (guardId) io.to(`guard:${guardId}`).emit('mine:changed', {});
};
app.get('/api/routes', requireUser, console_, (_req, res) => res.json({ routes: store.routes() }));
app.post('/api/routes', requireUser, console_, (req, res) => {
  const before = store.routes().find((r) => r.id === req.body?.id);
  const route = store.saveRoute(req.body ?? {}, req.user);
  routesChanged(route.guardId);
  if (before && before.guardId !== route.guardId) routesChanged(before.guardId);
  res.json({ route });
});
app.delete('/api/routes/:id', requireUser, console_, (req, res) => {
  const route = store.deleteRoute(req.params.id, req.user);
  routesChanged(route.guardId);
  res.json({ ok: true });
});
app.get('/api/patrols', requireUser, console_, (req, res) => res.json({ patrols: store.patrols(Math.min(60, Number(req.query.days) || 7)) }));
app.post('/api/patrols', requireUser, (req, res) => {
  const rep = req.body ?? {};
  // A guard's phone reports for that guard only.
  const own = req.user.role === 'guard' ? { guardId: req.user.id, guardName: req.user.name } : {};
  const out = store.upsertPatrol({ ...rep, ...own }, 'network', req.user);
  io.to('console').emit('patrol:updated', { patrol: out.patrol });
  res.status(out.created ? 201 : 200).json(out);
});
app.post('/api/cable/patrol', requireUser, console_, (req, res) => {
  const p = req.body ?? {};
  if (p.t !== 'PPPATROL1' || !p.rep) return res.status(400).json({ error: 'Not a Park Patrol patrol-report picture' });
  const out = store.upsertPatrol(p.rep, 'cable', req.user);
  io.to('console').emit('patrol:updated', { patrol: out.patrol });
  res.status(out.created ? 201 : 200).json(out);
});

/* ── USB dock: automatic handover when a device is plugged in ──────────────
   server/lib/dock.js watches the USB port; these routes are (a) the
   dashboard's view and buttons, and (b) what the app on the device calls
   through the cable (127.0.0.1 on the device = this laptop, via adb reverse). */
const isLoopback = (req) => ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress);
app.get('/api/dock', requireUser, console_, (_req, res) => res.json({ ...dock.status(), handovers: store.handovers(30), hub: HUB_NAME }));
app.post('/api/dock/auto', requireUser, console_, (req, res) => {
  store.setDockAuto(Boolean(req.body?.on), req.user);
  io.to('console').emit('dock:device', { device: null, status: dock.status() });
  res.json(dock.status());
});
app.post('/api/dock/:serial/sync', requireUser, console_, async (req, res) => {
  try {
    await dock.wake(req.params.serial);
    res.json({ ok: true });
  } catch (e) {
    res.status(e.status || 500).json({ error: e.message });
  }
});
app.post('/api/dock/:serial/install', requireUser, console_, async (req, res) => {
  try {
    await dock.install(req.params.serial);
    store.audit('dock.install', req.user, { serial: req.params.serial });
    res.json({ ok: true });
  } catch (e) {
    res.status(e.status || 500).json({ error: e.message });
  }
});

/** The app on a docked device: a valid one-time dock key, arriving through the cable. */
function requireDock(req, res, next) {
  const d = isLoopback(req) ? dock.deviceForKey(req.get('x-dock-key')) : null;
  if (!d) return res.status(401).json({ error: 'Dock link expired — unplug and plug the cable in again' });
  req.dock = d;
  next();
}
/** Storage and battery as the device reports them (src/guard/offline/health.ts) — numbers only. */
function deviceHealth(h) {
  if (!h || typeof h !== 'object') return null;
  const n = (x, lo, hi) => (typeof x === 'number' && Number.isFinite(x) && x >= lo && x <= hi ? x : undefined);
  const out = {
    storageFree: n(h.storageFree, 0, 1e13),
    storageTotal: n(h.storageTotal, 1, 1e13),
    batteryPct: n(h.batteryPct, 0, 100),
    batteryTempC: n(h.batteryTempC, -40, 120),
    charging: typeof h.charging === 'boolean' ? h.charging : undefined,
    tickets: n(h.tickets, 0, 1e7),
    archived: n(h.archived, 0, 1e7),
    at: Date.now(),
  };
  return Object.values(out).some((v) => v !== undefined) ? out : null;
}
const dockGuard = (g) => (g && typeof g === 'object' ? { id: str(g.id, 40).toLowerCase(), name: str(g.name, 80) } : null);
/* Hello: the app proves nothing yet — the LAPTOP proves it holds the key the
   app was given (so another app on the device listening on the same port
   cannot pose as the Hub and collect tickets). */
app.post('/api/dock/device/hello', requireDock, (req, res) => {
  const b = req.body ?? {};
  const nonce = str(b.nonce, 128);
  if (nonce.length < 16) return res.status(400).json({ error: 'nonce required' });
  dock.hello(req.dock, {
    label: str(b.label, 60),
    guard: dockGuard(b.guard),
    appVersion: str(b.appVersion, 30),
    waiting: { tickets: Math.max(0, Math.trunc(num(b.waiting?.tickets) ?? 0)), patrols: Math.max(0, Math.trunc(num(b.waiting?.patrols) ?? 0)) },
    health: deviceHealth(b.health),
  });
  const nk = b.noticeKey;
  if (str(b.deviceId, 64) && nk && /^[0-9A-F]{8}$/.test(str(nk.kid, 8)) && nk.jwk?.kty === 'EC' && nk.jwk?.crv === 'P-256' && typeof nk.jwk.x === 'string' && typeof nk.jwk.y === 'string')
    store.addNoticeKey(str(b.deviceId, 64), nk.kid, { kty: 'EC', crv: 'P-256', x: str(nk.jwk.x, 64), y: str(nk.jwk.y, 64) });
  if (str(b.deviceId, 64)) {
    const patch = { platform: 'Android', lastCable: Date.now() };
    if (str(b.label, 60)) patch.label = str(b.label, 60);
    if (str(b.appVersion, 20)) patch.appVersion = str(b.appVersion, 20);
    const h = deviceHealth(b.health);
    if (h) patch.health = h;
    const d = store.touchDevice(str(b.deviceId, 64), patch);
    io.to('console').emit('device:status', { device: d });
  }
  res.json({ proof: dock.proofFor(req.get('x-dock-key'), nonce), hub: HUB_NAME, serverTime: Date.now() });
});
/* What the device takes back: the fine schedule set on the dashboard, every
   guard's active patrol routes, and the plate lists — repeat offenders (from
   the records, as the online phones get them), the dashboard's watch list and
   its exempt list — so the device warns at capture with no network. */
app.get('/api/dock/device/pack', requireDock, (req, res) => {
  const routes = {};
  for (const r of store.routes()) if (r.active) (routes[r.guardId] ||= []).push(r);
  // The signed-in guard's outlook and hotspots too, so the Patrol tab works on the device as on an online phone.
  const user = req.dock.guard ? store.findUser(req.dock.guard.id) : null;
  res.json({ ...fieldPack({ violations: store.violations() }, user), fines: store.fines(10), routes, ...devicePlateLists(), serverTime: Date.now() });
});
const PHOTO_TYPES = { 'image/jpeg': '.jpg', 'image/png': '.png', 'image/webp': '.webp' };
function writeDockPhoto(ph) {
  if (!ph?.data) return null;
  const ext = PHOTO_TYPES[ph.type] ?? '.jpg';
  const buf = Buffer.from(String(ph.data), 'base64');
  if (!buf.length || buf.length > 8 * 1024 * 1024) throw store.httpError(413, 'Photo too large');
  const filename = `${Date.now()}-${crypto.randomBytes(4).toString('hex')}${ext}`;
  const file = path.join(store.UPLOAD_DIR, filename);
  fs.writeFileSync(file, buf);
  return [{ filename, path: file }];
}
app.post('/api/dock/device/ticket', requireDock, (req, res) => {
  const { payload: p, photos = {} } = req.body ?? {};
  if (p?.t !== 'PPCABLE1' || !p.rec) return res.status(400).json({ error: 'Not a Park Patrol ticket' });
  const files = {};
  try {
    for (const kind of ['vehicle', 'plate']) {
      const f = writeDockPhoto(photos[kind]);
      if (f) files[kind] = f;
    }
    const label = str(p.rec.deviceLabel, 60) || req.dock.label || 'the device';
    const out = importCableTicket({ p, files, importedBy: { id: 'dock', name: 'USB dock', role: 'system' }, cableNote: `handed over automatically when ${label} was plugged in` });
    dock.progress(req.dock, out.created ? 'created' : 'duplicate');
    res.status(out.created ? 201 : 200).json(out.body);
  } catch (e) {
    Object.values(files).flat().forEach((f) => fs.rm(f.path, { force: true }, () => {}));
    dock.progress(req.dock, 'failed');
    res.status(e.status || 500).json({ error: e.message });
  }
});
app.post('/api/dock/device/patrol', requireDock, (req, res) => {
  try {
    const out = store.upsertPatrol(req.body?.rep ?? {}, 'cable', { id: 'dock', name: 'USB dock' });
    dock.progress(req.dock, 'patrols');
    io.to('console').emit('patrol:updated', { patrol: out.patrol });
    res.status(out.created ? 201 : 200).json(out);
  } catch (e) {
    res.status(e.status || 500).json({ error: e.message });
  }
});
app.post('/api/dock/device/done', requireDock, (req, res) => {
  dock.finish(req.dock, { archived: Math.trunc(num(req.body?.archived) ?? 0), failed: Math.trunc(num(req.body?.failed) ?? 0) });
  res.json({ ok: true });
});

app.get('/api/stats', requireUser, console_, (_req, res) => res.json(store.stats()));
app.get('/api/devices', requireUser, console_, (_req, res) => res.json({ devices: store.devices() }));

app.get('/api/export.csv', requireUser, console_, (req, res) => {
  const ids = req.query.ids ? new Set(String(req.query.ids).split(',')) : null;
  const esc = (x) => `"${String(x ?? '').replace(/"/g, '""')}"`;
  const iso = (t) => (t ? new Date(t).toISOString() : '');
  const head = ['ref', 'type', 'severity', 'plate_emirate', 'plate_code', 'plate_number', 'area', 'landmark', 'lat', 'lng', 'guard', 'device', 'captured_at', 'received_at', 'captured_offline', 'status', 'voided', 'void_reason', 'edits', 'notes', 'notice_issued_at', 'notice_issued_by', 'fine_aed', 'notice_prints'];
  const rows = store
    .violations()
    .filter((v) => !ids || ids.has(v.id))
    .map((v) =>
      [
        v.ref, typeById(v.type)?.label ?? v.type, v.severity, v.plate?.emirate, v.plate?.code, v.plate?.number,
        areaById(v.location?.areaId)?.label ?? '', v.location?.landmark, v.location?.gps?.lat, v.location?.gps?.lng,
        v.guardName, v.deviceLabel, iso(v.capturedAt), iso(v.receivedAt), v.capturedOffline ? 'yes' : 'no', v.status,
        v.voided ? 'yes' : 'no', v.voidReason ?? '', v.edits?.length ?? 0, v.notes,
        iso(v.notices?.[0]?.at), v.notices?.[0]?.by ?? '', v.notices?.[0]?.notice?.fine ?? '', v.notices?.length ?? 0,
      ].map(esc).join(','),
    );
  res.set('Content-Type', 'text/csv; charset=utf-8');
  res.set('Content-Disposition', `attachment; filename="violations-${new Date().toISOString().slice(0, 10)}.csv"`);
  res.send(`﻿${[head.join(','), ...rows].join('\n')}`);
});

/* ── the laptop's data: disk space and backup to a USB drive ───────────── */
app.get('/api/system/storage', requireUser, console_, async (_req, res) => {
  res.json({ ...storageStatus({ dataDir: store.DATA_PATH, lastBackup: store.lastBackup() }), drives: await listDrives(store.DATA_PATH), job: backupJob() });
});
app.post('/api/system/backup', requireUser, console_, async (req, res) => {
  const drives = await listDrives(store.DATA_PATH);
  const drive = drives.find((d) => d.root === req.body?.root);
  if (!drive) return res.status(400).json({ error: 'Choose a USB drive from the list (plug one in, then refresh)' });
  try {
    const actor = req.user;
    const job = startBackup({ root: drive.root, dataDir: store.DATA_PATH, storeFile: store.STORE_PATH, hubName: HUB_NAME, flush: () => store.flushNow(), done: (r) => store.setLastBackup(r, actor) });
    res.status(202).json({ job });
  } catch (e) {
    res.status(e.status || 500).json({ error: e.message });
  }
});
app.get('/api/system/backup', requireUser, console_, (_req, res) => res.json({ job: backupJob() }));

/* ── verify a printed notice (its QR code, typed by a USB scanner, pasted, or read from a photo) ── */
app.post('/api/notices/verify', requireUser, console_, (req, res) => {
  const r = verifyNotice(req.body?.text, store);
  if (r.error) return res.status(400).json(r);
  store.audit('notice.verify', req.user, { ref: r.ref, result: r.result });
  res.json(r);
});

/* ── plate lists: exempt (do not fine) and watch (look out for) ─────────── */
/** "AD 13 48217", "DXB-A-27654", or separate emirate/code/number → a plate, or null. */
function parsePlate(input) {
  let emirate = str(input?.emirate, 8).toUpperCase();
  let code = str(input?.code, 4).toUpperCase().replace(/[^A-Z0-9]/g, '');
  let number = str(input?.number, 12).replace(/\D/g, '');
  if (!number && input?.plate) {
    const parts = String(input.plate).toUpperCase().split(/[\s\-_/|]+/).filter(Boolean);
    if (parts.length && EMIRATES.some((e) => e.id === parts[0])) emirate = parts.shift();
    number = (parts.pop() || '').replace(/\D/g, '');
    code = (parts.join('') || '').replace(/[^A-Z0-9]/g, '').slice(0, 3);
  }
  if (!EMIRATES.some((e) => e.id === emirate)) emirate = 'AD';
  if (!number || number.length > 6) return null;
  return { emirate, code, number };
}
const isoDay = (x) => (/^\d{4}-\d{2}-\d{2}$/.test(String(x || '')) ? String(x) : null);
function devicePlateLists() {
  const lists = store.plateListsForDevice();
  const listed = lists.watch.map((r) => ({ key: plateKey(r.plate), plate: r.plate, count: 0, last: r.addedAt, types: {}, escalation: r.reason ? `Watch list: ${r.reason}` : 'On the watch list', listed: r.reason || 'On the watch list' }));
  const repeat = repeatOffenders(store.violations()).map((o) => ({ key: o.key, plate: o.plate, count: o.count, last: o.last, types: o.types, escalation: o.escalation }));
  const byKey = new Map(repeat.map((o) => [o.key, o]));
  for (const w of listed) byKey.set(w.key, byKey.has(w.key) ? { ...byKey.get(w.key), listed: w.listed } : w);
  return {
    watchlist: [...byKey.values()],
    exempt: lists.exempt.map((r) => ({ key: plateKey(r.plate), plate: r.plate, reason: r.reason, until: r.until })),
  };
}
app.get('/api/plate-lists', requireUser, console_, (_req, res) => res.json(store.plateLists()));
app.post('/api/plate-lists/:list', requireUser, console_, (req, res) => {
  const plate = parsePlate(req.body);
  if (!plate) return res.status(400).json({ error: 'Enter the plate number (and emirate and code)' });
  try {
    const row = store.addPlateEntry(req.params.list, { plate, reason: str(req.body?.reason, 120), until: isoDay(req.body?.until) }, req.user);
    io.to('console').emit('plates:changed', {});
    res.status(201).json(row);
  } catch (e) {
    res.status(e.status || 500).json({ error: e.message });
  }
});
/* CSV: emirate,code,number,reason,until — or plate,reason,until ("AD 13 48217"). A header row is skipped. */
app.post('/api/plate-lists/:list/import', requireUser, console_, (req, res) => {
  const text = String(req.body?.csv ?? '');
  if (text.length > 2_000_000) return res.status(413).json({ error: 'File too large' });
  const lines = text.replace(/^\uFEFF/, '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const split = (l) => l.split(/[,;\t]/).map((c) => c.trim().replace(/^"|"$/g, ''));
  const entries = [];
  const skipped = [];
  for (const [i, line] of lines.entries()) {
    const c = split(line);
    if (i === 0 && /emirate|plate|number/i.test(line) && !/\d{2,}/.test(c.join(''))) continue; // header
    const plate = c.length >= 3 && /^\d+$/.test(c[2].replace(/\D/g, '') || 'x') && EMIRATES.some((e) => e.id === c[0].toUpperCase()) ? parsePlate({ emirate: c[0], code: c[1], number: c[2] }) : parsePlate({ plate: c[0] });
    const rest = c.length >= 3 && plate && c[2].replace(/\D/g, '') === plate.number ? c.slice(3) : c.slice(1);
    if (!plate) {
      skipped.push(i + 1);
      continue;
    }
    entries.push({ plate, reason: str(rest[0], 120), until: isoDay(rest[1]) });
  }
  if (!entries.length) return res.status(400).json({ error: 'No plates found. Use columns: emirate, code, number, reason, until (YYYY-MM-DD).' });
  try {
    const added = store.importPlateEntries(req.params.list, entries, req.user);
    io.to('console').emit('plates:changed', {});
    res.json({ added, skipped });
  } catch (e) {
    res.status(e.status || 500).json({ error: e.message });
  }
});
app.delete('/api/plate-lists/:list/:key', requireUser, console_, (req, res) => {
  try {
    store.removePlateEntry(req.params.list, req.params.key, req.user);
    io.to('console').emit('plates:changed', {});
    res.json({ ok: true });
  } catch (e) {
    res.status(e.status || 500).json({ error: e.message });
  }
});

/* ── intelligence ───────────────────────────────────────────────────────── */
const pack = () => intelPack({ violations: store.violations(), devices: store.devices(), users: store.users().map(store.publicUser) });

app.get('/api/intel', requireUser, console_, (_req, res) => res.json({ ...pack(), ai: llmStatus() }));

/* What a guard's phone caches for offline use, plus the state of their own recent records. */
app.get('/api/intel/field', requireUser, (req, res) => {
  const since = Date.now() - 8 * 86_400_000;
  const mine = store
    .violations()
    .filter((v) => v.guardId === req.user.id && v.receivedAt >= since)
    .map((v) => ({ id: v.id, status: v.status, voided: v.voided, voidReason: v.voidReason, correction: v.correction ?? null, edited: (v.edits?.length ?? 0) > 0, plate: v.plate, type: v.type }));
  const routes = store.routes().filter((r) => r.guardId === req.user.id && r.active);
  res.json({ ...fieldPack({ violations: store.violations() }, req.user), mine, fines: store.fines(10), routes, serverTime: Date.now() });
});

/* The written brief. The model only words what the engine computed — every number comes from the pack. */
app.post('/api/intel/brief', requireUser, console_, async (_req, res) => {
  const p = pack();
  const facts = {
    summary: p.summary,
    top_advisories: p.advisories.slice(0, 6).map((a) => ({ priority: a.priority, title: a.title, why: a.rootCause, actions: a.actions })),
    forecast_next24: p.forecast.next24,
    forecast_by_area: p.forecast.areas.slice(0, 5).map((a) => ({ area: a.label, next24: a.next24, peak: `${a.peakHour}:00` })),
    hotspots: p.hotspots.slice(0, 5).map((h) => ({ area: h.label, last7: h.count7, trendPct: h.trendPct, peak: h.peakWindow, types: h.topTypes.map((t) => t.label) })),
    repeat_offenders: p.offenders.slice(0, 5).map((o) => ({ plate: [o.plate.emirate, o.plate.code, o.plate.number].join(' '), count: o.count, escalation: o.escalation })),
  };
  const st = llmStatus();
  if (!st.ready) return res.json({ engine: p.engine, text: p.summary.join('\n'), model: null });
  const r = await complete({
    system:
      'You brief the supervisor of a city parking-enforcement control room in Abu Dhabi. Write 4–6 short bullet points: what matters most right now, where to deploy guards, and which vehicles to escalate. Use ONLY the numbers in the facts JSON; never invent figures. Plain English, no headings.',
    messages: [{ role: 'user', content: `Facts:\n${JSON.stringify(facts)}` }],
  });
  if (r.error || r.notConfigured) return res.json({ engine: p.engine, text: p.summary.join('\n'), model: null, note: r.text });
  res.json({ engine: `${st.label} · ${st.model}`, text: r.text, model: st.model });
});

/* ── field team ─────────────────────────────────────────────────────────── */
app.get('/api/team', requireUser, console_, (_req, res) => res.json({ team: store.teamRows() }));

app.post('/api/team', requireUser, console_, (req, res) => {
  const { id, name, role, area, phone, password } = req.body ?? {};
  // Supervisors can add guards; only an admin can mint another supervisor or admin.
  if (role && role !== 'guard' && req.user.role !== 'admin') return res.status(403).json({ error: 'Only an admin can add supervisors or admins' });
  const user = store.createUser({ id, name, role: role || 'guard', area, phone, password }, req.user);
  io.to('console').emit('team:changed', {});
  res.status(201).json({ user: store.publicUser(user) });
});

app.patch('/api/team/:id', requireUser, console_, (req, res) => {
  const user = store.updateUser(req.params.id, req.body ?? {}, req.user);
  io.to('console').emit('team:changed', {});
  res.json({ user: store.publicUser(user) });
});

/* ── the web app (laptop / Hub package) ─────────────────────────────────────
   Hashed build files are cached for good; index.html, the service worker and
   version.json are always revalidated, so a new package shows up at once. Any
   other GET that is not the API falls back to index.html (it picks the
   dashboard or the guard app from the path). */
if (WEB_DIR && fs.existsSync(path.join(WEB_DIR, 'index.html'))) {
  app.use(
    express.static(WEB_DIR, {
      index: false,
      setHeaders: (res, file) => {
        const rel = path.relative(WEB_DIR, file).replace(/\\/g, '/');
        res.set('Cache-Control', rel.startsWith('assets/') ? 'public, max-age=31536000, immutable' : 'no-cache');
      },
    }),
  );
  app.get(/^\/(?!api\/|uploads\/|socket\.io\/).*/, (_req, res) => {
    res.set('Cache-Control', 'no-cache');
    res.sendFile(path.join(WEB_DIR, 'index.html'));
  });
} else if (WEB_DIR) console.warn(`[web] WEB_DIR has no index.html (${WEB_DIR}) — build the web app first`);

/* ── errors ─────────────────────────────────────────────────────────────── */
app.use((err, _req, res, _next) => {
  if (err instanceof multer.MulterError) return res.status(413).json({ error: `Photo upload: ${err.message}` });
  const status = err.status || 500;
  if (status >= 500) console.error('[api]', err);
  res.status(status).json({ error: err.message || 'Server error' });
});

/* ── Socket.IO: dashboard fan-out, device presence, guard positions ─────── */
const server = http.createServer(app);
const io = new SocketServer(server, { cors: { origin: corsOrigin, credentials: true }, maxHttpBufferSize: 1e6 });

/** deviceId → number of open sockets (a phone can briefly hold two during a reconnect). */
const deviceSockets = new Map();

io.on('connection', (socket) => {
  const auth = socket.handshake.auth ?? {};
  const user = store.userForToken(auth.token);
  if (!user) {
    socket.emit('auth:invalid');
    return socket.disconnect(true);
  }

  if (auth.surface === 'console') {
    if (!['supervisor', 'admin'].includes(user.role)) return socket.disconnect(true);
    socket.join('console');
    socket.emit('devices:state', { devices: store.devices(), stats: store.stats() });
    return;
  }

  // A field device.
  const deviceId = String(auth.deviceId || '').slice(0, 64);
  if (!deviceId) return socket.disconnect(true);
  deviceSockets.set(deviceId, (deviceSockets.get(deviceId) ?? 0) + 1);
  socket.join(`guard:${user.id}`);

  const hello = (info = {}) => {
    const d = store.touchDevice(deviceId, {
      online: true,
      userId: user.id,
      userName: user.name,
      label: String(info.label ?? auth.label ?? 'Phone').slice(0, 60),
      platform: String(info.platform ?? auth.platform ?? '').slice(0, 40),
      appVersion: String(info.appVersion ?? auth.appVersion ?? '').slice(0, 20),
      pendingAtHello: Number(info.pending ?? auth.pending) || 0,
    });
    io.to('console').emit('device:status', { device: d });
  };
  hello();
  socket.on('device:hello', hello);

  // Where the guard is (real GPS, or the labelled demo position) — for the live map.
  let lastPos = 0;
  socket.on('device:position', (p = {}) => {
    const lat = Number(p.lat);
    const lng = Number(p.lng);
    if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) return;
    if (Date.now() - lastPos < 4000) return; // a chatty client cannot flood the dashboards
    lastPos = Date.now();
    const d = store.touchDevice(deviceId, { position: { lat, lng, accuracy: Number(p.accuracy) || null, demo: Boolean(p.demo), at: Date.now() } });
    io.to('console').emit('device:status', { device: d });
  });

  socket.on('disconnect', () => {
    const left = (deviceSockets.get(deviceId) ?? 1) - 1;
    if (left > 0) return deviceSockets.set(deviceId, left);
    deviceSockets.delete(deviceId);
    const d = store.touchDevice(deviceId, { online: false });
    io.to('console').emit('device:status', { device: d });
  });
});

const HUB_URL = `http://localhost:${PORT}`;
function openBrowser(url) {
  try {
    const [cmd, args] = process.platform === 'win32' ? ['cmd', ['/c', 'start', '""', url]] : process.platform === 'darwin' ? ['open', [url]] : ['xdg-open', [url]];
    spawn(cmd, args, { stdio: 'ignore', detached: true, windowsHide: true, windowsVerbatimArguments: process.platform === 'win32' }).unref();
  } catch {
    /* no browser to open — the URL is printed */
  }
}

server.on('error', (err) => {
  if (err.code === 'EADDRINUSE') {
    if (OPEN_BROWSER) {
      // Started twice (double-clicked again): the first copy is serving — just show it.
      console.log(`\n  Park Patrol is already running — opening ${HUB_URL}\n`);
      openBrowser(HUB_URL);
      setTimeout(() => process.exit(0), 1500);
      return;
    }
    console.error(`\n  Port ${PORT} is already in use — an older API is probably still running.\n  Run \`npm run preflight\` (or stop that process) and start again.\n`);
    process.exit(1);
  }
  throw err;
});

server.listen(PORT, HOST, () => {
  const ai = llmStatus();
  console.log(`[api] Park Patrol API + Socket.IO on :${PORT} · AI: ${ai.ready ? `${ai.label} (${ai.model}${ai.vision ? `, vision ${ai.visionModel}` : ''})` : 'rules only (no LLM configured)'}`);
  if (WEB_DIR) {
    // Plain ASCII: older Windows console fonts cannot draw box characters.
    const line = `  +${'-'.repeat(58)}+`;
    const row = (t) => console.log(`  |  ${t.padEnd(56)}|`);
    console.log(`\n${line}`);
    row('Park Patrol laptop is running - no internet needed.');
    row(`Dashboard: ${HUB_URL}`);
    row('Sign in:   supervisor / Astrikos2026');
    row('Keep this window open. Close it to stop Park Patrol.');
    console.log(`${line}\n`);
  }
  if (OPEN_BROWSER) openBrowser(HUB_URL);
  // Watch the USB port for guards' devices (laptop / Hub use; set PP_DOCK=0 to switch off).
  void dock.start({
    hubName: HUB_NAME,
    hubPort: PORT,
    getAuto: () => store.dockAuto(),
    emit: (event, payload) => io.to('console').emit(event, payload),
    onHandover: (h) => io.to('console').emit('dock:handover', { handover: store.addHandover(h) }),
  });
});

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => {
    store.flushNow();
    process.exit(0);
  });
}
