/**
 * The USB dock, device side: the automatic handover to the laptop ("Hub")
 * the moment the guard's device is plugged in. Android app only.
 *
 * The laptop (server/lib/dock.js) sees the device on the cable, maps the
 * device's 127.0.0.1:4357 to itself (adb reverse) and hands this app a
 * one-time dock key (DockReceiver.java → DockPlugin "dock" event). Then:
 *
 *   1. hello   the app sends a random challenge; the laptop must answer with
 *              HMAC(key, challenge) — proof it is the computer that sent the
 *              key, not another app on the device listening on that port
 *   2. tickets every ticket not yet on the laptop, with its photos and the
 *              fine as issued; each one the laptop confirms is ARCHIVED here
 *              (kept with its photos, never deleted, no longer sent)
 *   3. patrols the patrol reports that changed since the last handover
 *   4. pack    what the dashboard set comes back: the fine schedule, patrol
 *              routes, the exempt and watch lists (with this shift's repeat
 *              offenders already counted) and the guard's patrol outlook
 *   5. done    the laptop logs the handover
 *
 * A pulled cable just stops the run: what was confirmed is archived, the rest
 * goes at the next connection (the laptop stores each ticket once).
 */
import { useSyncExternalStore } from 'react';
import { CapacitorHttp, registerPlugin, type PluginListenerHandle } from '@capacitor/core';
import { APP_VERSION, NATIVE_APP, type FieldPack } from '../../lib/api';
import { CABLE_TAG } from '../../lib/cable';
import { setFines, type FineSchedule } from '../../lib/fines';
import type { PatrolRoute } from '../../lib/patrol';
import { allRecords, firstNoticeOp, pendingOps, photosFor, updateOp, updateRecord, type LocalRecord } from '../offline/db';
import { deviceInfo } from '../offline/device';
import { noticePublicKey } from '../offline/noticeSign';
import { deviceHealth } from '../offline/health';
import { getSession } from '../offline/offlineAuth';
import { adoptDockPack, recordsChanged } from '../offline/sync';
import { adoptServerRoutes, markUploaded, reportsToUpload, type LocalReport } from '../patrol/patrolStore';

interface DockRequest {
  key: string;
  port: number;
  hub: string;
}
interface UsbState {
  connected: boolean;
  configured: boolean;
  /** USB debugging is on for this connection (needed for the automatic handover). */
  debugging: boolean;
  fileTransfer: boolean;
}
interface DockPluginApi {
  usbState(): Promise<UsbState>;
  addListener(event: 'dock', cb: (r: DockRequest) => void): Promise<PluginListenerHandle>;
  addListener(event: 'usb', cb: (s: UsbState) => void): Promise<PluginListenerHandle>;
}
const Dock = registerPlugin<DockPluginApi>('Dock');

export type DockPhase = 'idle' | 'connecting' | 'sending' | 'done' | 'error';
export interface DockState {
  usb: UsbState | null;
  phase: DockPhase;
  hub?: string;
  total: number;
  sent: number;
  already: number;
  failed: number;
  patrols: number;
  message?: string;
  at?: number;
}

let state: DockState = { usb: null, phase: 'idle', total: 0, sent: 0, already: 0, failed: 0, patrols: 0 };
const listeners = new Set<() => void>();
function set(patch: Partial<DockState>) {
  state = { ...state, ...patch };
  listeners.forEach((l) => l());
}
export const getDock = () => state;
export const useDock = () =>
  useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => void listeners.delete(l);
    },
    () => state,
  );
/** Hide the result card. */
export const dismissDock = () => set({ phase: 'idle', message: undefined });

/* ── helpers ────────────────────────────────────────────────────────────── */
const hex = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
const fromHex = (h: string) => new Uint8Array((h.match(/../g) ?? []).map((x) => parseInt(x, 16)));
async function hmac(keyHex: string, msg: string) {
  const k = await crypto.subtle.importKey('raw', fromHex(keyHex), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return hex(new Uint8Array(await crypto.subtle.sign('HMAC', k, new TextEncoder().encode(msg))));
}
function b64(buf: ArrayBuffer) {
  const bytes = new Uint8Array(buf);
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}
const round = (n: number | null | undefined, dp = 6) => (n == null ? n : Math.round(n * 10 ** dp) / 10 ** dp);

class DockHttpError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

/** One call to the laptop through the cable (native HTTP: no browser CORS / mixed-content rules in the way). */
async function call<T>(req: DockRequest, method: 'GET' | 'POST', path: string, data?: unknown): Promise<T> {
  const r = await CapacitorHttp.request({
    url: `http://127.0.0.1:${req.port}${path}`,
    method,
    headers: { 'Content-Type': 'application/json', 'x-dock-key': req.key },
    data,
    connectTimeout: 8000,
    readTimeout: 60_000,
  });
  const body = (typeof r.data === 'string' ? safeJson(r.data) : r.data) as T & { error?: string };
  if (r.status >= 400) throw new DockHttpError(body?.error || `Laptop answered ${r.status}`, r.status);
  return body;
}
const safeJson = (s: string) => {
  try {
    return JSON.parse(s);
  } catch {
    return { error: s.slice(0, 200) };
  }
};

/** The ticket as the laptop stores it (same format as the ticket picture's code, with the full notice). */
async function payloadFor(rec: LocalRecord) {
  let fine = null;
  if (rec.firstNotice) {
    const op = await firstNoticeOp(rec.id);
    const n = op?.notice?.notice ?? rec.firstNotice;
    fine = {
      opId: op?.id ?? `${rec.id}-notice-1`,
      at: op?.notice?.at ?? n.issuedAt,
      method: op?.notice?.method ?? 'unknown',
      ...(op?.notice?.printer ? { printer: op.notice.printer } : {}),
      notice: n,
    };
  }
  const plate = rec.server?.plate ?? rec.plate;
  return {
    t: CABLE_TAG,
    ex: Date.now(),
    rec: {
      id: rec.id,
      ref: rec.ref,
      type: rec.server?.type ?? rec.type,
      severity: rec.severity,
      plate: { emirate: plate.emirate, code: plate.code, number: plate.number, raw: plate.raw, source: plate.source, ...(plate.confidence != null ? { confidence: Math.round(plate.confidence) } : {}) },
      location: {
        areaId: rec.location.areaId,
        landmark: rec.location.landmark,
        gps: rec.location.gps ? { lat: round(rec.location.gps.lat)!, lng: round(rec.location.gps.lng)!, accuracy: rec.location.gps.accuracy != null ? Math.round(rec.location.gps.accuracy) : null, demo: Boolean(rec.location.gps.demo) } : null,
      },
      notes: rec.notes,
      guardId: rec.guardId,
      guardName: rec.guardName,
      deviceId: rec.deviceId,
      deviceLabel: rec.deviceLabel,
      capturedAt: rec.capturedAt,
      capturedOffline: rec.capturedOffline,
    },
    fine,
    ph: [],
  };
}

/** Not on the laptop yet — or on it, but its fine was issued after the handover. */
const toSend = (r: LocalRecord) => !r.archivedAt || (Boolean(r.firstNotice) && !r.hubFineAt);
export const waitingForHub = (recs: LocalRecord[]) => recs.filter(toSend);

/* ── the handover ───────────────────────────────────────────────────────── */
let running: string | null = null;
/** A newer handover (the laptop's "Sync now") replaces an older one still running. */
let generation = 0;
/** Handed over at least once since the cable went in: a re-check with nothing new then stays silent. */
let doneThisConnection = false;

async function runDock(req: DockRequest) {
  if (running === req.key) return;
  running = req.key;
  const my = ++generation;
  const hub = req.hub || 'the laptop';
  const recs = waitingForHub(await allRecords()).sort((a, b) => a.capturedAt - b.capturedAt);
  const reports: LocalReport[] = await reportsToUpload();
  // The laptop re-checks a device left on the cable every few minutes; with nothing new, say nothing.
  const silent = doneThisConnection && recs.length === 0 && reports.length === 0;
  const show = (patch: Partial<DockState>) => {
    if (!silent && my === generation) set(patch);
  };
  show({ phase: 'connecting', hub, total: 0, sent: 0, already: 0, failed: 0, patrols: 0, message: `Connecting to ${hub} over the cable…`, at: Date.now() });
  let archived = 0;
  let failed = 0;
  try {
    const dev = await deviceInfo();
    const session = await getSession();

    // 1. hello: the laptop proves it holds the key this app was given over adb.
    const nonce = hex(crypto.getRandomValues(new Uint8Array(24)));
    const hi = await call<{ proof: string; hub: string }>(req, 'POST', '/api/dock/device/hello', {
      nonce,
      deviceId: dev.deviceId,
      // Only a name the guard gave this device; otherwise the laptop shows the model it reads over USB (e.g. "SUNMI V3e").
      label: dev.name || null,
      // The public half of this device's notice-signing key, so the laptop can check its printed notices.
      noticeKey: await noticePublicKey(),
      health: await deviceHealth(),
      appVersion: APP_VERSION,
      guard: session ? { id: session.user.id, name: session.user.name } : null,
      waiting: { tickets: recs.length, patrols: reports.length },
    });
    if (hi.proof !== (await hmac(req.key, nonce))) throw new Error('This is not the Park Patrol laptop — nothing was sent');
    const hubName = hi.hub || hub;

    // 3. tickets, oldest first; archive each one the laptop confirms.
    show({ phase: 'sending', hub: hubName, total: recs.length, message: recs.length ? `Sending to ${hubName}…` : 'Nothing new to send' });
    const opsByRecord = new Map<string, string[]>();
    for (const o of await pendingOps()) if (o.kind === 'notice') opsByRecord.set(o.violationId, [...(opsByRecord.get(o.violationId) ?? []), o.id]);
    for (const rec of recs) {
      const payload = await payloadFor(rec);
      const photos: Record<string, { type: string; data: string }> = {};
      for (const p of await photosFor(rec.id)) photos[p.kind] = { type: p.type, data: b64(p.buf) };
      let res: { created: boolean; violation: { receivedAt: number }; fine: { logged: boolean; error?: string } | null };
      try {
        res = await call(req, 'POST', '/api/dock/device/ticket', { payload, photos });
      } catch (e) {
        if (e instanceof DockHttpError && e.status !== 401) {
          // The laptop refused THIS ticket (e.g. damaged data) — keep it here, mark it, carry on.
          await updateRecord(rec.id, { lastError: `Laptop: ${e.message}` });
          failed += 1;
          show({ failed: state.failed + 1 });
          continue;
        }
        throw e; // cable pulled / link expired: stop
      }
      const now = Date.now();
      const fineOk = Boolean(payload.fine) && Boolean(res.fine) && !res.fine?.error;
      await updateRecord(rec.id, {
        archivedAt: rec.archivedAt ?? now,
        archivedBy: hubName,
        syncState: 'synced',
        syncedAt: rec.syncedAt ?? now,
        receivedAt: res.violation?.receivedAt ?? now,
        lastError: undefined,
        ...(fineOk ? { hubFineAt: now } : {}),
      });
      if (fineOk) for (const id of opsByRecord.get(rec.id) ?? []) await updateOp(id, { state: 'done' });
      archived += 1;
      show(res.created ? { sent: state.sent + 1 } : { already: state.already + 1 });
      recordsChanged();
    }

    // 3. patrol reports.
    for (const r of reports) {
      const { updatedAt: _u, cableExportedAt: _c, uploadedAt: _up, ...rep } = r;
      try {
        await call(req, 'POST', '/api/dock/device/patrol', { rep });
        await markUploaded(r.id, Date.now());
        show({ patrols: state.patrols + 1 });
      } catch (e) {
        if (!(e instanceof DockHttpError) || e.status === 401) throw e;
      }
    }

    // 4. what the dashboard set: fines, patrol routes, plate lists, outlook.
    try {
      const pack = await call<Partial<FieldPack> & { fines?: FineSchedule; routes?: Record<string, PatrolRoute[]> }>(req, 'GET', '/api/dock/device/pack');
      if (pack.fines?.schedule) setFines({ schedule: pack.fines.schedule, updatedAt: pack.fines.updatedAt, updatedBy: pack.fines.updatedBy });
      for (const [guardId, routes] of Object.entries(pack.routes ?? {})) await adoptServerRoutes(guardId, routes);
      await adoptDockPack(pack);
    } catch (e) {
      if (e instanceof DockHttpError && e.status === 401) throw e;
      /* an older laptop: the tickets are already across */
    }

    // 5. done.
    await call(req, 'POST', '/api/dock/device/done', { archived, failed });
    doneThisConnection = true;
    if (silent || my !== generation) return;
    const parts = [state.sent ? `${state.sent} ticket${state.sent === 1 ? '' : 's'} sent` : recs.length ? '' : 'No new tickets'];
    if (state.already) parts.push(`${state.already} already there`);
    if (state.patrols) parts.push(`${state.patrols} patrol report${state.patrols === 1 ? '' : 's'}`);
    if (state.failed) parts.push(`${state.failed} not accepted — see Records`);
    set({ phase: 'done', message: `${parts.filter(Boolean).join(' · ')}. Everything sent stays on this device under Archived.`, at: Date.now() });
    navigator.vibrate?.([30, 60, 30]);
  } catch (e) {
    if (silent || my !== generation) return; // a quiet re-check, or replaced by a newer handover
    const msg = (e as Error)?.message || String(e);
    const cable = /connect|timeout|failed to|unreachable|refused|reset|closed|network/i.test(msg) && !(e instanceof DockHttpError);
    set({
      phase: 'error',
      message: cable
        ? `The cable connection was lost${archived ? ` after ${archived} ticket${archived === 1 ? '' : 's'}` : ''}. Plug it in again — the rest go then; nothing is lost.`
        : msg,
      at: Date.now(),
    });
  } finally {
    if (running === req.key) running = null;
    recordsChanged();
  }
}

/* ── start (once, at app start) ─────────────────────────────────────────── */
let started = false;
export function startDock() {
  if (!NATIVE_APP || started) return;
  started = true;
  void Dock.addListener('dock', (r) => void runDock(r));
  void Dock.addListener('usb', (usb) => {
    if (!usb.connected) doneThisConnection = false;
    set({ usb });
    if (!usb.connected && (state.phase === 'done' || state.phase === 'error')) dismissDock();
  });
  void Dock.usbState()
    .then((usb) => set({ usb }))
    .catch(() => {});
}
