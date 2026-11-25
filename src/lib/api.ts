/**
 * The shared client contract: backend URLs, domain types, the catalogue and
 * one `request()` helper. Both surfaces (guard app and dashboard) import from
 * here; screens never hand-roll fetch URLs or auth headers.
 *
 * URLs come from env only. In development they are empty, so calls go to the
 * same origin and the Vite proxy forwards /api, /uploads and /socket.io. In
 * production `.env.production` points at the API subdomain.
 */
import * as catalog from '../../shared/catalog.js';
import type { Notice } from './notice';
import type { FineSchedule } from './fines';
import type { PatrolRoute } from './patrol';
import { buildLabel } from './version';

const sameOrigin = () => (typeof window === 'undefined' ? '' : window.location.origin);
export const API_URL: string = ((import.meta.env.VITE_API_URL as string | undefined) ?? '').replace(/\/$/, '');
export const SOCKET_URL: string = ((import.meta.env.VITE_SOCKET_URL as string | undefined) ?? '').replace(/\/$/, '') || API_URL || sameOrigin();
/** Shown in Settings and reported by each phone (Field Team page), so a redeploy can be confirmed per device. */
export const APP_VERSION_NUMBER = '1.3';
export const APP_VERSION = `${APP_VERSION_NUMBER} · ${buildLabel()}`;

/** The installable phone app (Android APK built with Capacitor, `npm run android:build`). */
export const NATIVE_APP = import.meta.env.VITE_NATIVE === '1';
/** Built offline-only (the Android app): there is no server for it at all. */
export const CABLE_ONLY_BUILD = import.meta.env.VITE_CABLE_ONLY === '1';
const OFFLINE_KEY = 'pp.offlineMode';
/**
 * OFFLINE MODE — no server and no network at all: tickets leave the phone by USB cable only (the
 * Ministry campus has no Wi-Fi). The app never calls the API, signs in with the phone's saved
 * sign-in or the built-in demo accounts, and hands tickets over with "Send to laptop by cable".
 * Always on in the Android app; the web app's guard switches it in Settings → Online (read once at
 * start — switching restarts the app, so every part of it follows the same mode).
 */
export const CABLE_ONLY: boolean =
  CABLE_ONLY_BUILD ||
  (() => {
    try {
      return typeof localStorage !== 'undefined' && localStorage.getItem(OFFLINE_KEY) === '1';
    } catch {
      return false;
    }
  })();
/** Settings → Online switch (web app). Restarts the app in the chosen mode. */
export function setOfflineMode(offline: boolean) {
  if (CABLE_ONLY_BUILD) return;
  try {
    if (offline) localStorage.setItem(OFFLINE_KEY, '1');
    else localStorage.removeItem(OFFLINE_KEY);
  } catch {
    /* private mode — nothing to remember */
  }
  window.location.reload();
}

export const photoUrl = (p: string) => (/^(https?:|blob:|data:)/.test(p) ? p : `${API_URL}${p}`);

/* ── types ─────────────────────────────────────────────────────────────── */
export type Role = 'guard' | 'supervisor' | 'admin';
export type Severity = 'low' | 'medium' | 'high';
export type Status = 'new' | 'reviewed' | 'actioned' | 'dismissed';

export interface User {
  id: string;
  name: string;
  role: Role;
  area: string;
  phone: string;
  active: boolean;
  createdAt?: number;
}

export interface Plate {
  emirate: string;
  code: string;
  number: string;
  raw?: string;
  source: 'ocr' | 'manual';
  confidence?: number;
}

export interface Gps {
  lat: number;
  lng: number;
  accuracy: number | null;
  /** true when the position came from the labelled DEMO location, not a GPS receiver. */
  demo?: boolean;
}

export interface Violation {
  id: string;
  ref: string;
  type: string;
  severity: Severity;
  plate: Plate;
  location: { areaId: string; landmark: string; gps: Gps | null };
  notes: string;
  photos: { kind: 'vehicle' | 'plate'; url: string }[];
  guardId: string;
  guardName: string;
  deviceId: string;
  deviceLabel: string;
  capturedAt: number;
  capturedAtDevice?: number;
  capturedOffline: boolean;
  receivedAt: number;
  clockSkewMs: number;
  /** 'cable' = handed over by USB cable (read from the phone's ticket picture), not uploaded over a network. */
  via?: 'cable';
  status: Status;
  history: { at: number; by: string; action: string; note?: string }[];
  edits?: { at: number; by: string; reason: string; changes: Record<string, { from: unknown; to: unknown }> }[];
  voided?: boolean;
  voidReason?: string;
  voidedBy?: string;
  voidedAt?: number;
  correction?: { state: 'pending' | 'accepted' | 'dismissed'; reason: string; at: number; by: string; resolvedBy?: string; note?: string } | null;
  ai?: {
    plateCheck?: { ok: boolean; readable?: boolean; read?: { emirate: string | null; code: string; number: string }; agrees?: boolean; confidence?: number | null; note?: string | null; model?: string; label?: string; at: number };
  };
  updatedAt?: number;
  seeded?: boolean;
  /** Every penalty-notice print, oldest first. notices[0] is the original that issued the fine. */
  notices?: NoticePrint[];
}

export interface NoticePrint {
  id: string;
  no: number;
  at: number;
  receivedAt: number;
  copy: 'original' | 'duplicate' | 'office';
  surface: 'app' | 'dashboard';
  byId: string;
  by: string;
  deviceId?: string;
  deviceLabel?: string;
  method: string;
  printer?: string;
  notice: Notice;
}

/* ── intelligence (shared/intel.js) ────────────────────────────────────── */
export type AdvisoryPriority = 'critical' | 'high' | 'predictive' | 'medium' | 'info';
export interface Advisory {
  id: string;
  kind: string;
  priority: AdvisoryPriority;
  title: string;
  rootCause: string[];
  evidence: string[];
  actions: string[];
  impact: string;
  confidence: number;
  ids: string[];
  at: number;
  cta?: { label: string; action: 'open-record' | 'open-filter' | 'open-plate' | 'open-area' | 'open-team'; id?: string; filter?: string; plate?: string; areaId?: string };
}
export interface Hotspot {
  areaId: string;
  label: string;
  lat: number;
  lng: number;
  count7: number;
  prev7: number;
  trendPct: number;
  score: number;
  peakHour: number | null;
  peakWindow: string;
  topTypes: { id: string; label: string; n: number }[];
  high7: number;
}
export interface AreaForecast {
  areaId: string;
  label: string;
  next24: number;
  next3: number;
  peakHour: number;
  samples: number;
}
export interface Forecast {
  method: string;
  trendFactor: number;
  confidence: number;
  next24: number;
  hourly: { hour: number; expected: number }[];
  areas: AreaForecast[];
}
export interface Offender {
  key: string;
  plate: Plate;
  count: number;
  last: number;
  first?: number;
  types: Record<string, number>;
  areas?: Record<string, number>;
  ids?: string[];
  escalation: string;
  /** On the dashboard's watch list, with its reason. */
  listed?: string;
}
/** A plate the dashboard marked exempt (staff, VIP, People of Determination permit): warn — do not fine. */
export interface ExemptPlate {
  key: string;
  plate: Plate;
  reason: string;
  until: string | null;
}
export interface PlateListEntry {
  key: string;
  plate: Plate;
  reason: string;
  until: string | null;
  addedAt: number;
  addedBy: string;
  updatedAt?: number;
  updatedBy?: string;
}
export interface Anomaly {
  kind: string;
  tone: 'danger' | 'warning' | 'info';
  ids: string[];
  title: string;
  detail: string;
}
export interface IntelPack {
  engine: string;
  at: number;
  summary: string[];
  advisories: Advisory[];
  forecast: Forecast;
  hotspots: Hotspot[];
  offenders: Offender[];
  anomalies: Anomaly[];
  deployment: { need: (AreaForecast & { guards: number })[]; suggestions: { guardId: string; guardName: string; from: string; to: string; toAreaId: string; window: string; gain: number; reason: string }[] };
  hourProfile: number[];
  ai?: { ready: boolean; vision?: boolean; label?: string; model?: string; reason?: string };
}
export interface FieldPack {
  engine: string;
  at: number;
  area: string;
  outlook: (AreaForecast & { topTypes: { id: string; label: string; n: number }[]; trendPct: number; count7: number }) | null;
  hotspots: { areaId: string; label: string; count7: number; trendPct: number; peakWindow: string; topTypes: { id: string; label: string; n: number }[] }[];
  watchlist: Offender[];
  /** Exempt plates (from the dashboard, via the USB handover). */
  exempt?: ExemptPlate[];
  mine: { id: string; status: Status; voided: boolean; voidReason?: string; correction: Violation['correction']; edited: boolean; plate: Plate; type: string }[];
  fines?: FineSchedule;
  /** This guard's patrol routes (online phones; offline phones scan them from the dashboard). */
  routes?: PatrolRoute[];
  serverTime?: number;
}

export interface Device {
  deviceId: string;
  label?: string;
  platform?: string;
  appVersion?: string;
  userId?: string;
  userName?: string;
  online?: boolean;
  lastSeen?: number;
  lastSync?: number;
  /** Last USB-cable handover from this phone. */
  lastCable?: number;
  firstSeen?: number;
  pendingAtHello?: number;
  position?: { lat: number; lng: number; accuracy: number | null; demo: boolean; at: number };
  health?: DeviceHealthReport;
}

/** USB dock (automatic handover when a device is plugged into the laptop) — server/lib/dock.js. */
export type DockPhase = 'new' | 'checking' | 'unauthorized' | 'offline' | 'no-app' | 'installing' | 'ready' | 'waking' | 'syncing' | 'done' | 'warning' | 'error';
export interface DockDevice {
  serial: string;
  state: string;
  phase: DockPhase;
  message: string;
  model: string | null;
  manufacturer: string | null;
  android: string | null;
  appInstalled?: boolean;
  appVersion: string | null;
  label: string | null;
  guard: { id: string; name: string } | null;
  waiting: { tickets: number; patrols: number } | null;
  health: DeviceHealthReport | null;
  progress: { startedAt: number; total: number; created: number; duplicate: number; failed: number; patrols: number } | null;
  last: { at: number; created: number; duplicate: number; failed: number; patrols: number; archived: number | null } | null;
  connectedAt: number;
}
/** Storage and battery as a device reported them at its last plug-in. */
export interface DeviceHealthReport {
  storageFree?: number;
  storageTotal?: number;
  batteryPct?: number;
  batteryTempC?: number;
  charging?: boolean;
  tickets?: number;
  archived?: number;
  at: number;
}
export interface DockStatus {
  adb: { found: boolean; version: string | null; error: string | null };
  apk: boolean;
  auto: boolean;
  devices: DockDevice[];
}
export interface Handover {
  id: string;
  at: number;
  serial: string;
  device: string;
  guard: { id: string; name: string } | null;
  startedAt: number | null;
  sent: number;
  duplicate: number;
  failed: number;
  patrols: number;
  archived?: number | null;
  result: 'ok' | 'partial' | 'interrupted';
  note?: string;
}

export interface Stats {
  noticesToday?: number;
  finesTodayAed?: number;
  noticesTotal?: number;
  reprintsToday?: number;
  total: number;
  today: number;
  todayOffline: number;
  offlineTotal: number;
  awaitingReview: number;
  corrections: number;
  voided: number;
  devicesOnline: number;
  devicesTotal: number;
  guardsActive: number;
  byType: Record<string, number>;
  last7: { day: number; count: number }[];
}

export interface TeamRow extends User {
  today: number;
  total: number;
  offlineCaptured: number;
  noticesToday?: number;
  notices?: number;
  reprints?: number;
  lastRecord: number | null;
  online: boolean;
  lastSeen: number | null;
  devices: { deviceId: string; label?: string; online?: boolean; lastSeen?: number; platform?: string }[];
}

export interface ViolationType {
  id: string;
  label: string;
  short: string;
  labelAr?: string;
  shortAr?: string;
  severity: Severity;
  icon: string;
  /** Offence code printed on the notice. */
  code?: string;
  /** Fine in AED (sample schedule); null = assessed later. */
  fine?: number | null;
}
export interface Area {
  id: string;
  label: string;
  labelAr?: string;
  lat: number;
  lng: number;
}

/* ── catalogue (bundled copy of shared/catalog.js — works offline) ─────── */
export const VIOLATION_TYPES = catalog.VIOLATION_TYPES as ViolationType[];
export const AREAS = catalog.AREAS as Area[];
export const EMIRATES = catalog.EMIRATES as { id: string; label: string; labelAr?: string }[];
export const STATUSES = catalog.STATUSES as { id: Status; label: string; labelAr?: string }[];
export const CITY = catalog.CITY as { name: string; lat: number; lng: number; zoom: number };
export const typeOf = (id: string) => VIOLATION_TYPES.find((t) => t.id === id);
export const areaOf = (id: string) => AREAS.find((a) => a.id === id);
export const emirateOf = (id: string) => EMIRATES.find((e) => e.id === id);
export const statusLabel = (id: string) => STATUSES.find((s) => s.id === id)?.label ?? id;

/* ── request ───────────────────────────────────────────────────────────── */
export class ApiError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

export async function request<T>(path: string, init: RequestInit & { token?: string; timeoutMs?: number } = {}): Promise<T> {
  const { token, timeoutMs = 20_000, ...rest } = init;
  const headers = new Headers(rest.headers);
  if (token) headers.set('Authorization', `Bearer ${token}`);
  if (rest.body && typeof rest.body === 'string') headers.set('Content-Type', 'application/json');
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(`${API_URL}${path}`, { ...rest, headers, signal: ctrl.signal, cache: 'no-store' });
    const text = await res.text();
    let data: unknown = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = null;
    }
    if (!res.ok) throw new ApiError(res.status, (data as { error?: string } | null)?.error || `${res.status} ${res.statusText}`);
    return data as T;
  } finally {
    clearTimeout(timer);
  }
}

/* ── formatting ────────────────────────────────────────────────────────── */
export const fmtTime = (t?: number | null) => (t ? new Date(t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : '—');
export const fmtDate = (t?: number | null) => (t ? new Date(t).toLocaleDateString([], { day: '2-digit', month: 'short' }) : '—');
export const fmtDateTime = (t?: number | null) => (t ? `${fmtDate(t)}, ${fmtTime(t)}` : '—');

export function ago(t?: number | null, now = Date.now()) {
  if (!t) return 'never';
  const s = Math.max(0, Math.round((now - t) / 1000));
  if (s < 45) return 'just now';
  const m = Math.round(s / 60);
  if (m < 60) return `${m} min ago`;
  const h = Math.round(m / 60);
  if (h < 24) return `${h} h ago`;
  return `${Math.round(h / 24)} d ago`;
}

export function duration(ms: number) {
  const m = Math.round(ms / 60000);
  if (m < 1) return '< 1 min';
  if (m < 60) return `${m} min`;
  const h = Math.floor(m / 60);
  return `${h} h ${m % 60} min`;
}

export const plateText = (p?: Plate) => (p ? [p.code, p.number].filter(Boolean).join(' ') || '—' : '—');
