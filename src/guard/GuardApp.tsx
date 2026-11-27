/**
 * The guard app — what a security guard uses on patrol. Installable to the
 * Home Screen (Android and iPhone) and fully usable with no network:
 *
 *   sign in (offline after the first time) → scan & record a violation → it is
 *   saved on the phone at once → it uploads by itself when back online.
 *
 * Tabs: Home · Records · (record) · Patrol (AI outlook, hotspots, plate
 * watchlist — cached, works offline) · Settings (GPS demo/real, theme, device).
 *
 * State lives in IndexedDB (offline/db.ts); this file is screens only. The
 * connection badge is the honest one from the sync engine: green means OUR
 * server answered, not merely that Wi-Fi is on. The look is a deliberate
 * "material" layer (guard.css): textured ground, lit surfaces, pressable
 * controls — it should feel like an installed app, not a web page.
 */
import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import {
  AlertTriangle, Camera, CheckCircle2, ChevronRight, Eye, EyeOff, Home, List, Loader2, Lock, LogOut, PlusSquare, RefreshCw, Settings, Share, Smartphone, Trash2,
  User as UserIcon, Wifi, WifiOff, X, RotateCcw, UploadCloud, Hourglass, Info, Pencil, Flag, Sparkles, TrendingUp, TrendingDown, Siren, Search, FlaskConical, Crosshair,   Moon, Sun, Ban, Gavel, Clock, Printer, Usb, HelpCircle, BadgeInfo, Archive, Languages, ShieldCheck,
} from 'lucide-react';
import { setLang, useLang } from '../lib/i18n';
import { registerSW } from 'virtual:pwa-register';
import { buildLabel, watchVersion } from '../lib/version';
import { request, ApiError, APP_VERSION, APP_VERSION_NUMBER, CABLE_ONLY, CABLE_ONLY_BUILD, NATIVE_APP, setOfflineMode, typeOf, areaOf, fmtDateTime, fmtTime, ago, statusLabel, type User } from '../lib/api';
import { HelpQA } from './HelpQA';
import { demoSignIn } from './offline/demoRoster';
import { ClientLogo, PlateChip, PoweredBy, TypeIcon, useNow, useTheme, applyTheme } from '../lib/ui';
import { allRecords, deleteUnsynced, photosFor, pruneSynced, queueOp, type LocalRecord } from './offline/db';
import { getSession, setSession, clearSession, verifyOffline, rememberCredential, lastUsername, setLastUsername, type Session } from './offline/offlineAuth';
import { deviceInfo, renameDevice, platformLabel, isIOS, isStandalone, requestPersistence, uuid } from './offline/device';
import {
  getStatus, subscribe, syncNow, startSyncEngine, connectSocket, disconnectSocket, onRecordsChanged, requeueFor, retryRecord, probe, recordsChanged, getFieldPack, subscribePack, refreshFieldPack,
} from './offline/sync';
import { useGpsMode, setGpsMode, wasAutoSwitched } from './offline/location';
import { warmUpOcr } from './offline/plateOcr';
import { warmUpPlateNet } from './offline/plateNet';
import { warmUpLicense, licenseSnapshot, subscribeLicense, refreshLicense, applyKey, expiryLabel, type LicenseStatus } from './offline/license';
import CaptureFlow from './CaptureFlow';
import { Sheet, Confirm, AskReason } from './Sheet';
import { PrintSheet, PrinterSettingsSection, FineScheduleSection } from './PrintNotice';
import { CableSheet } from './CableSheet';
import { DockBanner } from './DockBanner';
import { useDeviceHealth, usedShare, gb, STORAGE_WARN, STORAGE_CRITICAL } from './offline/health';
import { startDock } from './cable/dock';
import { detectSunmi } from './print/printer';
import { PatrolPanel } from './patrol/PatrolPanel';
import { reportsToHandOver, usePatrolVersion } from './patrol/patrolStore';
import { getPrinter } from './print/printer';
import './guard.css';

type Tab = 'home' | 'records' | 'patrol' | 'settings';

const useSync = () => useSyncExternalStore(subscribe, getStatus);
const useLicense = () => useSyncExternalStore(subscribeLicense, licenseSnapshot);

/** Forecasts are rates; a guard reads whole numbers. */
const approx = (n: number) => (n < 0.95 ? '<1' : `~${Math.round(n)}`);
const expectText = (n: number) => (n < 0.95 ? 'Fewer than 1 violation' : `About ${Math.round(n)} violation${Math.round(n) === 1 ? '' : 's'}`);
const usePack = () => useSyncExternalStore(subscribePack, getFieldPack);

function useRecords() {
  const [recs, setRecs] = useState<LocalRecord[]>([]);
  useEffect(() => {
    let alive = true;
    const load = () => void allRecords().then((r) => alive && setRecs(r));
    load();
    const off = onRecordsChanged(load);
    return () => {
      alive = false;
      off();
    };
  }, []);
  return recs;
}

/* ── service worker: offline shell + update prompt ──────────────────────── */
let updateSW: ((reload?: boolean) => Promise<void>) | null = null;
const swListeners = new Set<() => void>();
let swState: { needRefresh: boolean; offlineReady: boolean } = { needRefresh: false, offlineReady: false };
function setSw(p: Partial<typeof swState>) {
  swState = { ...swState, ...p };
  swListeners.forEach((l) => l());
}
/*
 * Updates: a new version is looked for on open, every 10 minutes, whenever the
 * app comes back to the foreground, and when /version.json says the server has
 * a new build. It installs in the background and is APPLIED AUTOMATICALLY while
 * no violation form is open (a form in progress is never reloaded; it applies
 * when the guard leaves the form). The banner remains as a manual fallback.
 */
let captureOpen = false;
let swReg: ServiceWorkerRegistration | null = null;
let reloading = false;
/** Activate the waiting version and reload onto it. The plugin's own reload hook does not always
 *  fire (seen in Chrome: new worker active, page still on the old build), so reload on the
 *  browser's controllerchange, with a timed fallback. */
function applyUpdateNow() {
  if (reloading) return;
  reloading = true;
  navigator.serviceWorker.addEventListener('controllerchange', () => window.location.reload(), { once: true });
  void updateSW?.(true);
  window.setTimeout(() => window.location.reload(), 4000);
}
function applyUpdateIfIdle() {
  if (swState.needRefresh && !captureOpen) applyUpdateNow();
}
export function setCaptureOpen(open: boolean) {
  captureOpen = open;
  if (!open) applyUpdateIfIdle();
}
// Offline mode never reaches for the network — not even to look for a new version.
const checkForUpdate = () => {
  if (navigator.onLine && !CABLE_ONLY) void swReg?.update().catch(() => {});
};
// The installed phone app carries its files inside the app — no service worker, no web updates.
if (typeof window !== 'undefined' && 'serviceWorker' in navigator && !NATIVE_APP) {
  updateSW = registerSW({
    immediate: true,
    onNeedRefresh: () => {
      setSw({ needRefresh: true });
      applyUpdateIfIdle();
    },
    onOfflineReady: () => setSw({ offlineReady: true }),
    onRegisteredSW: (_url, reg) => {
      if (!reg) return;
      swReg = reg;
      window.setInterval(checkForUpdate, 10 * 60 * 1000);
      document.addEventListener('visibilitychange', () => document.visibilityState === 'visible' && checkForUpdate());
    },
  });
  if (navigator.serviceWorker.controller) swState.offlineReady = true;
  if (!CABLE_ONLY) watchVersion(checkForUpdate, 5 * 60 * 1000);
}
const useSw = () =>
  useSyncExternalStore(
    (cb) => {
      swListeners.add(cb);
      return () => swListeners.delete(cb);
    },
    () => swState,
  );

/* ══════════════════════════════════════════════════════════════════════ */

export default function GuardApp() {
  const [session, setS] = useState<Session | null | undefined>(undefined);
  const [splash, setSplash] = useState(true);

  useEffect(() => {
    void getSession().then((s) => setS(s ?? null));
    void deviceInfo();
    void requestPersistence();
    void pruneSynced();
    startSyncEngine();
    startDock(); // Android app: automatic handover when the USB cable is plugged into the laptop
    void detectSunmi(); // Android app on a SUNMI handheld: use its built-in printer
    const t = setTimeout(() => setSplash(false), 650);
    return () => clearTimeout(t);
  }, []);

  useEffect(() => {
    if (session) {
      void connectSocket();
      warmUpOcr();
      warmUpPlateNet(); // the second plate reader (on-device network)
      warmUpLicense(); // check the subscription date
      void refreshFieldPack(true);
    } else disconnectSocket();
  }, [session]);

  if (session === undefined || splash) return <Splash />;
  if (!session) return <GuardSignIn onSignedIn={setS} />;
  return (
    <Shell
      session={session}
      onSignOut={async () => {
        await clearSession();
        setS(null);
      }}
    />
  );
}

function Splash() {
  return (
    <div className="g-splash m-shell">
      <img src="/brand/astrikos-solo.png" alt="" />
      <div className="g-splash-name">Park Patrol</div>
      <div className="g-splash-sub">Violation capture · works offline</div>
    </div>
  );
}

/* ── sign in ────────────────────────────────────────────────────────────── */
function GuardSignIn({ onSignedIn }: { onSignedIn: (s: Session) => void }) {
  const sync = useSync();
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [show, setShow] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    void lastUsername().then((u) => u && setUsername(u));
    void probe();
  }, []);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    const id = username.trim().toLowerCase();
    if (!id || !password) return setError('Enter your username and password');
    setBusy(true);
    setError(null);
    try {
      let user: User | null = null;
      let offline = false;
      if (CABLE_ONLY) {
        // No server exists for this app: the phone's own copy, else the built-in demo accounts.
        const cred = await verifyOffline(id, password);
        if (cred && cred !== 'unknown') user = cred.user;
        else {
          const demo = await demoSignIn(id, password);
          if (demo === 'unknown') throw new Error('Unknown account. Demo accounts: guard1 … guard4 and supervisor.');
          if (!demo) throw new Error('Wrong password');
          await rememberCredential(password, demo, '');
          user = demo;
        }
        offline = true;
      } else try {
        // Online first: the server is the only place a password is really checked.
        const res = await request<{ token: string; user: User }>('/api/auth/login', { method: 'POST', body: JSON.stringify({ username: id, password, surface: 'app' }), timeoutMs: 6000 });
        user = res.user;
        await rememberCredential(password, res.user, res.token);
        await requeueFor(res.user.id);
      } catch (err) {
        // A real "no" from the server is final — never fall back to the phone's copy.
        if (err instanceof ApiError) throw err;
        const cred = await verifyOffline(id, password);
        if (cred === 'unknown') throw new Error('No connection. The first sign-in on this phone needs internet — connect once, then you can sign in offline.');
        if (!cred) throw new Error('Wrong password (checked on this phone, offline)');
        user = cred.user;
        offline = true;
      }
      await setLastUsername(id);
      const s: Session = { user: user!, offline, at: Date.now() };
      await setSession(s);
      navigator.vibrate?.(25);
      onSignedIn(s);
      void syncNow();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="g-signin m-shell">
      {/* The USB handover runs whether or not anyone is signed in — show it here too. */}
      <div className="g-signin-dock">
        <DockBanner />
      </div>
      <LangSwitch />
      <form className="n-card g-signin-card" onSubmit={submit}>
        <ClientLogo />
        <div className="g-signin-brand">
          <img src="/brand/astrikos-solo.png" alt="" />
          <div>
            <div className="g-signin-name">Park Patrol</div>
            <div className="faint" style={{ fontSize: 12 }}>
              Parking & traffic enforcement
            </div>
          </div>
        </div>
        <ConnBadge />
        <div className="field">
          <label htmlFor="u">Username</label>
          <div className="n-input-wrap">
            <UserIcon size={17} />
            <input id="u" className="input" autoCapitalize="none" autoCorrect="off" autoComplete="username" value={username} onChange={(e) => setUsername(e.target.value)} placeholder="e.g. guard1" />
          </div>
        </div>
        <div className="field">
          <label htmlFor="p">Password</label>
          <div className="n-input-wrap">
            <Lock size={17} />
            <input id="p" className="input" type={show ? 'text' : 'password'} autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} />
            <button type="button" className="icon-btn" onClick={() => setShow((v) => !v)} aria-label={show ? 'Hide password' : 'Show password'}>
              {show ? <EyeOff size={18} /> : <Eye size={18} />}
            </button>
          </div>
        </div>
        {error && (
          <div className="form-error" role="alert">
            <AlertTriangle size={16} style={{ flex: 'none', marginTop: 1 }} />
            <span>{error}</span>
          </div>
        )}
        <button className="btn btn-primary btn-lg btn-block n-primary" disabled={busy}>
          {busy ? <Loader2 size={18} className="spin" /> : <Lock size={18} />}
          {sync.online === false && !CABLE_ONLY ? 'Sign in offline' : 'Sign in'}
        </button>
        <p className="signin-hint">
          {CABLE_ONLY_BUILD
            ? 'Stand-alone app — no network used; tickets go to the laptop by USB cable.'
            : CABLE_ONLY
              ? 'Offline mode — no internet used; tickets go to the laptop by USB cable.'
              : 'Works without internet after your first sign-in on this phone.'}{' '}
          Demo: guard1 … guard4 · Astrikos2026
        </p>
        {!CABLE_ONLY_BUILD && (
          // Also here, not only in Settings: a phone with no internet that never signed in online can still start.
          <button type="button" className="btn btn-ghost btn-sm g-mode-link" onClick={() => setOfflineMode(!CABLE_ONLY)}>
            {CABLE_ONLY ? <Wifi size={14} /> : <WifiOff size={14} />} {CABLE_ONLY ? 'Go online' : 'No internet? Use offline mode'}
          </button>
        )}
        <PoweredBy />
      </form>
    </div>
  );
}

/* ── connection badge ───────────────────────────────────────────────────── */
function ConnBadge({ compact = false }: { compact?: boolean }) {
  const s = useSync();
  if (CABLE_ONLY)
    return (
      <span className="chip chip-info n-chip">
        <WifiOff size={13} /> Offline mode{s.pending ? ` · ${s.pending} on phone` : ''}
      </span>
    );
  if (s.syncing && s.progress)
    return (
      <span className="chip chip-info n-chip">
        <RefreshCw size={13} className="spin" /> Uploading {s.progress.done}/{s.progress.total}
      </span>
    );
  if (s.online === null)
    return (
      <span className="chip n-chip">
        <Loader2 size={13} className="spin" /> Checking…
      </span>
    );
  if (s.online)
    return (
      <span className="chip chip-success n-chip">
        <span className="dot dot-on" /> Online{!compact && s.pending ? ` · ${s.pending} to upload` : ''}
      </span>
    );
  return (
    <span className="chip chip-warning n-chip">
      <WifiOff size={13} /> Offline{s.pending ? ` · ${s.pending} saved` : ''}
    </span>
  );
}

/* ── shell ──────────────────────────────────────────────────────────────── */
function Shell({ session, onSignOut }: { session: Session; onSignOut: () => void }) {
  const [tab, setTab] = useState<Tab>('home');
  const [capturing, setCapturing] = useState<{ editing?: LocalRecord | null } | null>(null);
  useEffect(() => setCaptureOpen(Boolean(capturing)), [capturing]);
  const [openId, setOpenId] = useState<string | null>(null);
  const [printId, setPrintId] = useState<string | null>(null);
  const [cableIds, setCableIds] = useState<string[] | null>(null);
  const [toast, setToast] = useState<{ text: string; tone: 'ok' | 'warn' } | null>(null);
  const [subOpen, setSubOpen] = useState(false);
  const lic = useLicense();
  // New fines need an active subscription; editing and handing over existing tickets never do.
  const newFine = useCallback(() => (lic.active ? setCapturing({}) : setSubOpen(true)), [lic.active]);
  const recs = useRecords();
  const sync = useSync();
  const sw = useSw();
  const gpsMode = useGpsMode();

  useEffect(() => {
    if (!toast) return;
    const t = setTimeout(() => setToast(null), 3800);
    return () => clearTimeout(t);
  }, [toast]);

  // Tell the guard when a batch finishes uploading — the moment the demo is about.
  const [seenSync, setSeenSync] = useState(sync.lastSyncAt);
  useEffect(() => {
    if (sync.lastSyncAt && sync.lastSyncAt !== seenSync) {
      setSeenSync(sync.lastSyncAt);
      setToast({ text: `${sync.lastSyncCount} violation${sync.lastSyncCount === 1 ? '' : 's'} uploaded to the control room`, tone: 'ok' });
      navigator.vibrate?.(30);
    }
  }, [sync.lastSyncAt, sync.lastSyncCount, seenSync]);

  const onSaved = useCallback((online: boolean | null, edited: boolean, id?: string) => {
    setCapturing(null);
    setTab('home');
    // Hand the fine over on the spot: the print screen opens for the new violation.
    if (id && !edited && getPrinter().offerAfterSave) setPrintId(id);
    setToast(
      CABLE_ONLY
        ? { text: edited ? 'Changes saved on this phone' : 'Saved on this phone', tone: 'ok' }
        : edited
          ? { text: 'Changes saved — will upload with the record', tone: 'ok' }
          : online
            ? { text: 'Saved — uploading now', tone: 'ok' }
            : { text: 'Saved on this phone — will upload when online', tone: 'warn' },
    );
    recordsChanged();
    void syncNow();
  }, []);

  if (capturing) return <CaptureFlow user={session.user} editing={capturing.editing} onCancel={() => setCapturing(null)} onSaved={onSaved} />;

  const open = openId ? recs.find((r) => r.id === openId) ?? null : null;
  const printing = printId ? recs.find((r) => r.id === printId) ?? null : null;

  return (
    <div className="g-shell m-shell">
      <header className="g-header">
        <div className="g-avatar" aria-hidden>
          {session.user.name
            .split(' ')
            .map((p) => p[0])
            .slice(0, 2)
            .join('')}
        </div>
        <div className="g-header-who">
          <div className="g-header-name">{session.user.name}</div>
          <div className="g-header-sub">
            {areaOf(session.user.area)?.label ?? 'All areas'}
            {gpsMode === 'demo' && <span className="g-demo-tag">DEMO GPS</span>}
          </div>
        </div>
        <ConnBadge compact />
      </header>
      <DockBanner />

      {sw.needRefresh && (
        <button className="g-banner g-banner-info" onClick={applyUpdateNow}>
          <RefreshCw size={16} /> A new version is ready — tap to update
        </button>
      )}

      <main className="g-main" key={tab}>
        {tab === 'home' && (
          <HomeTab
            session={session}
            recs={recs}
            onRecord={newFine}
            onOpen={(r) => setOpenId(r.id)}
            onAll={() => setTab('records')}
            onPatrol={() => setTab('patrol')}
            onCable={(ids) => setCableIds(ids)}
            lic={lic}
            onSubscribe={() => setSubOpen(true)}
          />
        )}
        {tab === 'records' && <RecordsTab recs={recs} onOpen={(r) => setOpenId(r.id)} />}
        {tab === 'patrol' && <PatrolTab session={session} onCable={() => setCableIds(recs.filter((r) => r.syncState !== 'synced').map((r) => r.id))} onToast={setToast} />}
        {tab === 'settings' && <SettingsTab session={session} onSignOut={onSignOut} />}
      </main>

      <nav className="g-nav" aria-label="Main">
        <NavBtn icon={<Home size={21} />} label="Home" active={tab === 'home'} onClick={() => setTab('home')} />
        <NavBtn icon={<List size={21} />} label="Records" active={tab === 'records'} onClick={() => setTab('records')} badge={sync.pending || undefined} />
        <div className="g-fab-slot">
          <button className="g-fab" onClick={newFine} aria-label="Record a violation">
            <Camera size={26} />
          </button>
        </div>
        <NavBtn icon={<Sparkles size={21} />} label="Patrol" active={tab === 'patrol'} onClick={() => setTab('patrol')} />
        <NavBtn icon={<Settings size={21} />} label="Settings" active={tab === 'settings'} onClick={() => setTab('settings')} />
      </nav>

      {open && (
        <RecordSheet
          rec={open}
          lic={lic}
          onSubscribe={() => {
            setOpenId(null);
            setSubOpen(true);
          }}
          onClose={() => setOpenId(null)}
          onEdit={() => {
            setOpenId(null);
            setCapturing({ editing: open });
          }}
          onToast={setToast}
          onPrint={() => {
            setOpenId(null);
            setPrintId(open.id);
          }}
          onCable={() => {
            setOpenId(null);
            setCableIds([open.id]);
          }}
        />
      )}
      {cableIds && (
        <CableSheet
          recs={cableIds.map((id) => recs.find((r) => r.id === id)).filter((r): r is LocalRecord => Boolean(r))}
          onClose={() => setCableIds(null)}
          onDone={(text) => {
            setCableIds(null);
            setToast({ text, tone: 'ok' });
          }}
        />
      )}
      {printing && (
        <PrintSheet
          rec={printing}
          onClose={() => setPrintId(null)}
          onSettings={() => {
            setPrintId(null);
            setTab('settings');
          }}
          onDone={(text) => {
            setPrintId(null);
            setToast({ text, tone: 'ok' });
          }}
        />
      )}
      {toast && (
        <div className="toast" role="status">
          {toast.tone === 'ok' ? <CheckCircle2 size={18} color="var(--app-success)" /> : <Hourglass size={18} color="var(--app-warning)" />}
          {toast.text}
        </div>
      )}
      {subOpen && <SubscriptionSheet lic={lic} onClose={() => setSubOpen(false)} />}
    </div>
  );
}

function NavBtn({ icon, label, active, onClick, badge }: { icon: React.ReactNode; label: string; active: boolean; onClick: () => void; badge?: number }) {
  return (
    <button className={`g-nav-btn${active ? ' is-active' : ''}`} onClick={onClick} aria-current={active ? 'page' : undefined}>
      <span className="g-nav-icon">
        {icon}
        {badge ? <span className="g-badge">{badge}</span> : null}
      </span>
      {label}
    </button>
  );
}

/* ── home ───────────────────────────────────────────────────────────────── */
function HomeTab({
  session, recs, onRecord, onOpen, onAll, onPatrol, onCable, lic, onSubscribe,
}: { session: Session; recs: LocalRecord[]; onRecord: () => void; onOpen: (r: LocalRecord) => void; onAll: () => void; onPatrol: () => void; onCable: (ids: string[]) => void; lic: LicenseStatus; onSubscribe: () => void }) {
  const s = useSync();
  const pack = usePack();
  const now = useNow();
  // Tickets still only on this phone — the ones to hand to the laptop by cable — and patrol reports.
  const onPhone = useMemo(() => recs.filter((r) => r.syncState !== 'synced'), [recs]);
  const notSaved = onPhone.filter((r) => !cableSaved(r)).length;
  const pv = usePatrolVersion();
  const [patrolsPending, setPatrolsPending] = useState(0);
  useEffect(() => {
    void reportsToHandOver().then((l) => setPatrolsPending(l.length));
  }, [pv]);
  const todaysOwn = useMemo(() => {
    const d = new Date();
    d.setHours(0, 0, 0, 0);
    return recs.filter((r) => r.capturedAt >= d.getTime() && r.guardId === session.user.id);
  }, [recs, session.user.id]);
  const today = todaysOwn.length;
  // The cached outlook is for the area of whoever loaded it — show it only to a guard of that area.
  const outlook = pack && pack.area === session.user.area ? pack.outlook : null;
  const health = useDeviceHealth();
  const used = usedShare(health);

  return (
    <>
      <InstallHint />
      {!lic.active ? (
        <button className="g-banner g-banner-danger" onClick={onSubscribe} role="alert">
          <Lock size={16} /> Subscription ended on {expiryLabel(lic.expiry)} — new fines are paused. Tap to subscribe.
        </button>
      ) : (
        lic.warning && (
          <button className="g-banner g-banner-warn" onClick={onSubscribe}>
            <Clock size={16} /> Subscription ends in {lic.daysLeft} day{lic.daysLeft === 1 ? '' : 's'} ({expiryLabel(lic.expiry)}). Tap to renew.
          </button>
        )
      )}
      {used != null && used >= STORAGE_WARN && (
        <div className={`g-banner ${used >= STORAGE_CRITICAL ? 'g-banner-danger' : 'g-banner-warn'}`} role="alert">
          <AlertTriangle size={16} />
          {used >= STORAGE_CRITICAL
            ? `Storage almost full — ${Math.round(used * 100)}% used, ${gb(health?.storageFree)} free. Tell your supervisor today: new photos may not save when it is full.`
            : `Storage ${Math.round(used * 100)}% used (${gb(health?.storageFree)} free). Tell your supervisor — tickets are kept on this device, so space only goes down.`}
        </div>
      )}
      {CABLE_ONLY ? (
        <section className="n-card g-status is-online">
          <div className="g-status-icon">
            <WifiOff size={22} />
          </div>
          <div style={{ flex: 1, minWidth: 0 }}>
            <div className="g-status-title">Offline mode — no internet used</div>
            <div className="g-status-sub">
              Everything is saved on this {NATIVE_APP ? 'device' : 'phone'}. {NATIVE_APP ? 'Plug it into the laptop with the USB cable — tickets go over by themselves and stay here under Archived.' : 'Hand tickets to the laptop with Send to laptop by cable.'}
              {!CABLE_ONLY_BUILD && ' To upload over the internet, switch Online on in Settings.'}
            </div>
          </div>
        </section>
      ) : (
      <section className={`n-card g-status ${s.online ? 'is-online' : s.online === false ? 'is-offline' : ''}`}>
        <div className="g-status-icon">{s.syncing ? <UploadCloud size={22} /> : s.online ? <CheckCircle2 size={22} /> : s.online === false ? <WifiOff size={22} /> : <Loader2 size={22} className="spin" />}</div>
        <div style={{ flex: 1, minWidth: 0 }}>
          <div className="g-status-title">
            {s.syncing ? 'Uploading to the control room…' : s.online ? (s.pending ? 'Connected — uploading' : 'Connected — all uploaded') : s.online === false ? 'No connection — working offline' : 'Checking connection…'}
          </div>
          <div className="g-status-sub">
            {s.online === false
              ? 'Keep recording. Everything is saved on this phone — hand it to the laptop by USB cable, or it uploads by itself when a connection is back.'
              : s.lastSyncAt
                ? `Last upload ${ago(s.lastSyncAt, now)}`
                : 'Violations upload as soon as they are saved.'}
          </div>
        </div>
        <button className="n-round" onClick={() => void syncNow()} aria-label="Sync now" disabled={s.syncing}>
          <RefreshCw size={18} className={s.syncing ? 'spin' : ''} />
        </button>
      </section>
      )}

      {session.offline && s.online === false && !CABLE_ONLY && (
        <div className="g-banner g-banner-warn">
          <Info size={16} /> Signed in offline. Your records are saved here and will upload with your account when online.
        </div>
      )}
      {s.needsSignIn.length > 0 && (
        <div className="g-banner g-banner-warn">
          <AlertTriangle size={16} /> Some records need an online sign-in by {s.needsSignIn.join(', ')} before they can upload.
        </div>
      )}
      {s.rejected > 0 && (
        <div className="g-banner g-banner-danger">
          <AlertTriangle size={16} /> {s.rejected} record{s.rejected > 1 ? 's' : ''} need fixing before upload — open Records.
        </div>
      )}

      <div className="g-tiles">
        <div className="n-card g-tile">
          <div className="kpi-value">{s.pending}</div>
          <div className="g-tile-label">{CABLE_ONLY ? 'On this phone, not yet on the laptop' : 'Saved on phone, waiting to upload'}</div>
        </div>
        <div className="n-card g-tile">
          <div className="kpi-value">{today}</div>
          <div className="g-tile-label">Recorded by you today</div>
        </div>
      </div>

      <button className="btn btn-primary btn-lg btn-block g-record n-primary" onClick={onRecord}>
        <Camera size={22} /> Record a violation
      </button>

      {/* Always here, online or offline: the cable is the hand-over that never needs a network. */}
      <button className="n-card g-ai-card g-cable-card" onClick={() => onCable(onPhone.length ? onPhone.map((r) => r.id) : todaysOwn.map((r) => r.id))}>
        <div className="g-ai-head">
          <span className="g-ai-brand">
            <Usb size={14} /> Send to laptop by cable
          </span>
          <ChevronRight size={16} className="faint" />
        </div>
        <div className="g-ai-title">
          {onPhone.length || patrolsPending ? (
            <>
              {onPhone.length} ticket{onPhone.length === 1 ? '' : 's'} on this phone
              {patrolsPending ? ` · ${patrolsPending} patrol report${patrolsPending === 1 ? '' : 's'}` : ''}
            </>
          ) : (
            'Nothing new to hand over'
          )}
        </div>
        <div className="g-ai-sub">
          {onPhone.length || patrolsPending
            ? notSaved || patrolsPending
              ? `${notSaved + patrolsPending} not yet saved for the laptop · no network needed`
              : 'All saved for the laptop — connect the cable'
            : todaysOwn.length
              ? `Tap to send today's ${todaysOwn.length} ticket${todaysOwn.length === 1 ? '' : 's'} again — the laptop skips any it already has`
              : 'New tickets and patrol reports appear here · no network needed'}
        </div>
      </button>

      {outlook && (
        <button className="n-card g-ai-card" onClick={onPatrol}>
          <div className="g-ai-head">
            <span className="g-ai-brand">
              <Sparkles size={14} /> AI patrol outlook
            </span>
            <ChevronRight size={16} className="faint" />
          </div>
          <div className="g-ai-title">
            {expectText(outlook.next3)} expected in {outlook.label.replace(/ \(.*\)$/, '')} in the next 3 h
          </div>
          <div className="g-ai-sub">
            Peak around {String(outlook.peakHour).padStart(2, '0')}:00 · usually {outlook.topTypes.map((t) => t.label.toLowerCase()).join(', ') || 'mixed'} · {outlook.trendPct >= 0 ? '+' : ''}
            {outlook.trendPct}% vs last week
          </div>
        </button>
      )}

      <section>
        <div className="g-section-head">
          <h3>Recent</h3>
          {recs.length > 0 && (
            <button className="btn btn-ghost btn-sm" onClick={onAll}>
              All records <ChevronRight size={14} />
            </button>
          )}
        </div>
        {recs.length === 0 ? <Empty /> : <RecordList recs={recs.slice(0, 5)} onOpen={onOpen} />}
      </section>
    </>
  );
}

function InstallHint() {
  const [hidden, setHidden] = useState(() => {
    try {
      return localStorage.getItem('pp.installHint') === 'hidden';
    } catch {
      return false;
    }
  });
  if (NATIVE_APP || isStandalone() || hidden) return null;
  const hide = () => {
    setHidden(true);
    try {
      localStorage.setItem('pp.installHint', 'hidden');
    } catch {
      /* ignore */
    }
  };
  return (
    <div className="n-card g-install">
      <Smartphone size={20} style={{ flex: 'none' }} />
      <div style={{ flex: 1 }}>
        <strong>Install for offline use</strong>
        <div className="muted" style={{ fontSize: 13, marginTop: 2 }}>
          {isIOS() ? (
            <>
              Tap <Share size={13} style={{ verticalAlign: '-2px' }} /> Share (in Chrome: the share icon in the address bar), then <b>Add to Home Screen</b>
              <PlusSquare size={13} style={{ verticalAlign: '-2px', marginLeft: 4 }} />. Open it from the icon and sign in once while online.
            </>
          ) : (
            <>
              In Chrome open the ⋮ menu and tap <b>Install app</b> (or <b>Add to Home screen</b>). Open it from the icon.
            </>
          )}
        </div>
      </div>
      <button className="icon-btn" onClick={hide} aria-label="Dismiss">
        <X size={16} />
      </button>
    </div>
  );
}

function Empty({ text = 'No violations recorded on this phone yet.' }: { text?: string }) {
  return (
    <div className="n-card g-empty">
      <Camera size={28} />
      <div>{text}</div>
    </div>
  );
}

/* ── records ────────────────────────────────────────────────────────────── */
type RecFilter = 'all' | 'waiting' | 'uploaded' | 'attention';
function RecordsTab({ recs, onOpen }: { recs: LocalRecord[]; onOpen: (r: LocalRecord) => void }) {
  const [filter, setFilter] = useState<RecFilter>('all');
  const [q, setQ] = useState('');
  const attention = (r: LocalRecord) => r.syncState === 'rejected' || r.syncState === 'auth' || Boolean(r.server?.voided) || r.server?.correction?.state === 'pending' || Boolean(r.correctionQueued);
  const list = recs.filter((r) => {
    if (q && !`${r.plate.code}${r.plate.number} ${r.ref} ${typeOf(r.type)?.short}`.toLowerCase().includes(q.toLowerCase().replace(/\s+/g, ''))) return false;
    if (filter === 'waiting') return r.syncState !== 'synced';
    if (filter === 'uploaded') return r.syncState === 'synced';
    if (filter === 'attention') return attention(r);
    return true;
  });
  const counts = { all: recs.length, waiting: recs.filter((r) => r.syncState !== 'synced').length, uploaded: recs.filter((r) => r.syncState === 'synced').length, attention: recs.filter(attention).length };
  return (
    <>
      <div className="n-search">
        <Search size={16} />
        <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search plate or reference" aria-label="Search records" />
      </div>
      <div className="n-segment" role="tablist">
        {(['all', 'waiting', 'uploaded', 'attention'] as RecFilter[]).map((f) => (
          <button key={f} role="tab" aria-selected={filter === f} className={filter === f ? 'is-on' : ''} onClick={() => setFilter(f)}>
            {f === 'all' ? 'All' : f === 'waiting' ? (CABLE_ONLY ? 'To send' : 'To upload') : f === 'uploaded' ? (CABLE_ONLY ? 'Archived' : 'Uploaded') : 'Attention'}
            <span className="n-seg-count">{counts[f]}</span>
          </button>
        ))}
      </div>
      {list.length === 0 ? <Empty text={recs.length ? 'Nothing matches.' : undefined} /> : <RecordList recs={list} onOpen={onOpen} />}
      <p className="faint" style={{ fontSize: 12, textAlign: 'center', margin: '10px 0 0' }}>
        {NATIVE_APP
          ? 'Tickets the laptop has received move to Archived. They stay on this device with their photos — nothing is deleted.'
          : 'Uploaded records stay on this phone for 7 days; the control room keeps them all.'}
      </p>
    </>
  );
}

/** Saved as a picture for the laptop, and not edited or fined since (else the picture is out of date). */
const cableSaved = (r: LocalRecord) => Boolean(r.cableExportedAt) && Math.max(r.editedAt ?? 0, r.printedAt ?? 0) <= (r.cableExportedAt ?? 0);

export function SyncChip({ r }: { r: LocalRecord }) {
  if (r.server?.voided)
    return (
      <span className="chip chip-danger">
        <Ban size={12} /> Voided
      </span>
    );
  if (r.correctionQueued || r.server?.correction?.state === 'pending')
    return (
      <span className="chip chip-warning">
        <Flag size={12} /> Mistake reported
      </span>
    );
  switch (r.syncState) {
    case 'synced':
      if (r.archivedAt && !r.server)
        return (
          <span className="chip chip-success">
            <Archive size={12} /> {r.firstNotice && !r.hubFineAt ? 'Archived · fine to send' : 'Archived'}
          </span>
        );
      if (r.server?.status === 'actioned')
        return (
          <span className="chip chip-success">
            <Gavel size={12} /> Fine issued
          </span>
        );
      if (r.server?.status === 'dismissed') return <span className="chip">Dismissed</span>;
      return (
        <span className="chip chip-success">
          <CheckCircle2 size={12} /> Uploaded
        </span>
      );
    case 'syncing':
      return (
        <span className="chip chip-info">
          <RefreshCw size={12} className="spin" /> Uploading
        </span>
      );
    case 'rejected':
      return (
        <span className="chip chip-danger">
          <AlertTriangle size={12} /> Needs fixing
        </span>
      );
    case 'auth':
      return (
        <span className="chip chip-warning">
          <UserIcon size={12} /> Sign-in needed
        </span>
      );
    default:
      if (cableSaved(r))
        return (
          <span className="chip chip-info">
            <Usb size={12} /> Saved for laptop
          </span>
        );
      return (
        <span className="chip chip-warning">
          <Hourglass size={12} /> On phone
        </span>
      );
  }
}

function RecordList({ recs, onOpen }: { recs: LocalRecord[]; onOpen: (r: LocalRecord) => void }) {
  return (
    <div className="n-card n-list">
      {recs.map((r) => (
        <button key={r.id} className="g-row" onClick={() => onOpen(r)}>
          <div className="g-thumb">{r.thumb ? <img src={r.thumb} alt="" /> : <TypeIcon icon={typeOf(r.type)?.icon} size={20} />}</div>
          <div className="g-row-main">
            <div className="g-row-top">
              <PlateChip plate={r.server?.plate ?? r.plate} />
              <span className="g-row-type">{typeOf(r.server?.type ?? r.type)?.short ?? r.type}</span>
            </div>
            <div className="g-row-sub">
              {fmtTime(r.capturedAt)} · {areaOf(r.location.areaId)?.label ?? (r.location.gps ? 'GPS only' : 'No location')}
            </div>
          </div>
          <SyncChip r={r} />
        </button>
      ))}
    </div>
  );
}

function RecordSheet({
  rec, onClose, onEdit, onToast, onPrint, onCable, lic, onSubscribe,
}: { rec: LocalRecord; onClose: () => void; onEdit: () => void; onToast: (t: { text: string; tone: 'ok' | 'warn' }) => void; onPrint: () => void; onCable: () => void; lic: LicenseStatus; onSubscribe: () => void }) {
  const [photos, setPhotos] = useState<{ kind: string; url: string }[]>([]);
  const [ask, setAsk] = useState<'delete' | 'mistake' | null>(null);
  useEffect(() => {
    let urls: string[] = [];
    void photosFor(rec.id).then((ps) => {
      urls = ps.map((p) => URL.createObjectURL(new Blob([p.buf], { type: p.type })));
      setPhotos(ps.map((p, i) => ({ kind: p.kind, url: urls[i] })));
    });
    return () => urls.forEach((u) => URL.revokeObjectURL(u));
  }, [rec.id, rec.syncState]);
  const t = typeOf(rec.server?.type ?? rec.type);
  const plate = rec.server?.plate ?? rec.plate;
  const synced = rec.syncState === 'synced';
  const canEdit = !synced && rec.syncState !== 'syncing';
  const canReport = !CABLE_ONLY && synced && !rec.server?.voided && !rec.correctionQueued && rec.server?.correction?.state !== 'pending';

  async function reportMistake(reason: string) {
    await queueOp({ id: uuid(), kind: 'correction', violationId: rec.id, guardId: rec.guardId, reason, createdAt: Date.now(), state: 'pending' });
    recordsChanged();
    void syncNow();
    setAsk(null);
    onToast({ text: getStatus().online ? 'Mistake reported to the control room' : 'Mistake report saved — sends when online', tone: 'ok' });
  }

  return (
    <div className="g-sheet-wrap" onClick={onClose}>
      <div className="g-sheet" onClick={(e) => e.stopPropagation()} role="dialog" aria-label="Violation details">
        <div className="g-sheet-grip" />
        <div className="g-sheet-head">
          <div>
            <div className="eyebrow mono">{rec.ref}</div>
            <h3 style={{ marginTop: 4 }}>{t?.label ?? rec.type}</h3>
          </div>
          <button className="icon-btn" onClick={onClose} aria-label="Close">
            <X size={20} />
          </button>
        </div>
        <div className="g-sheet-body">
          {rec.server?.voided && (
            <div className="g-note g-note-danger">
              <Ban size={15} /> Voided by the control room{rec.server.voidReason ? `: "${rec.server.voidReason}"` : ''}. It will not lead to a fine.
            </div>
          )}
          {rec.server?.edited && !rec.server.voided && (
            <div className="g-note g-note-info">
              <Pencil size={15} /> Corrected by the control room — showing their version.
            </div>
          )}
          {(rec.correctionQueued || rec.server?.correction?.state === 'pending') && (
            <div className="g-note g-note-warn">
              <Flag size={15} /> Mistake reported{rec.correctionQueued ? ' (sends when online)' : ''} — the control room will review it.
            </div>
          )}
          {rec.server?.correction?.state === 'dismissed' && (
            <div className="g-note g-note-info">
              <Info size={15} /> Your mistake report was reviewed; the record was kept.
            </div>
          )}

          {!lic.active ? (
            <SubscribeToSee onSubscribe={onSubscribe} />
          ) : (
          <>
          <div className="g-photos">
            {photos.length > 0
              ? photos.map((p) => (
                  <figure key={p.kind}>
                    <img src={p.url} alt={p.kind} />
                    <figcaption>{p.kind === 'vehicle' ? 'Vehicle' : 'Plate close-up'}</figcaption>
                  </figure>
                ))
              : rec.thumb && (
                  <figure>
                    <img src={rec.thumb} alt="" />
                    <figcaption>{synced ? 'Full photos are on the server' : 'Photo'}</figcaption>
                  </figure>
                )}
          </div>
          <dl className="g-dl">
            <dt>Plate</dt>
            <dd>
              <PlateChip plate={plate} /> <span className="faint">{plate.source === 'ocr' ? 'read by plate reader, confirmed' : 'typed'}</span>
            </dd>
            <dt>Status</dt>
            <dd>
              <SyncChip r={rec} /> {synced && rec.server && !rec.server.voided && <span className="faint">· {statusLabel(rec.server.status)}</span>}
              {rec.lastError && !synced && <div className="faint" style={{ marginTop: 4 }}>{rec.lastError}</div>}
            </dd>
            <dt>Captured</dt>
            <dd>
              {fmtDateTime(rec.capturedAt)} {rec.capturedOffline && <span className="chip chip-warning">offline</span>}
            </dd>
            {rec.syncedAt && (
              <>
                <dt>Uploaded</dt>
                <dd>{fmtDateTime(rec.syncedAt)}</dd>
              </>
            )}
            <dt>Location</dt>
            <dd>
              {areaOf(rec.location.areaId)?.label ?? '—'}
              {rec.location.landmark && ` · ${rec.location.landmark}`}
              {rec.location.gps && (
                <div className="faint mono">
                  {rec.location.gps.lat.toFixed(5)}, {rec.location.gps.lng.toFixed(5)} (±{Math.round(rec.location.gps.accuracy ?? 0)} m){rec.location.gps.demo ? ' · demo' : ''}
                </div>
              )}
            </dd>
            {rec.notes && (
              <>
                <dt>Notes</dt>
                <dd>{rec.notes}</dd>
              </>
            )}
            {rec.printCount ? (
              <>
                <dt>Notice</dt>
                <dd>
                  Printed {rec.printCount}× · last {fmtDateTime(rec.printedAt)}
                </dd>
              </>
            ) : null}
            <dt>Guard</dt>
            <dd>
              {rec.guardName} · {rec.deviceLabel}
            </dd>
          </dl>
          </>
          )}
          {rec.archivedAt && (
            <div className="g-note g-note-info">
              <Archive size={15} /> On the laptop{rec.archivedBy ? ` (${rec.archivedBy})` : ''} since {fmtDateTime(rec.archivedAt)}. Archived on this device — kept with its photos, never deleted.
              {rec.firstNotice && !rec.hubFineAt ? ' The fine was issued after the handover; it goes to the laptop at the next connection.' : ''}
            </div>
          )}
          {!rec.server?.voided && (
            <button className="btn btn-primary btn-lg btn-block n-primary" onClick={onPrint}>
              <Printer size={18} /> {rec.printCount ? 'Reprint penalty notice' : 'Print penalty notice'}
            </button>
          )}
          <div className="g-sheet-actions">
            <button className="btn btn-lg" onClick={onCable}>
              <Usb size={16} /> Send to laptop
            </button>
            {canEdit && (
              <button className="btn btn-lg" onClick={onEdit}>
                <Pencil size={16} /> Edit
              </button>
            )}
            {rec.syncState === 'rejected' && (
              <button className="btn btn-lg" onClick={() => void retryRecord(rec.id)}>
                <RotateCcw size={16} /> Upload again
              </button>
            )}
            {canEdit && (
              <button className="btn btn-lg btn-danger" onClick={() => setAsk('delete')}>
                <Trash2 size={16} /> Delete
              </button>
            )}
            {canReport && (
              <button className="btn btn-lg" onClick={() => setAsk('mistake')}>
                <Flag size={16} /> Report a mistake
              </button>
            )}
          </div>
        </div>
      </div>
      {ask === 'delete' && (
        <Confirm
          title="Delete this violation?"
          body="It has not been uploaded, so it will be gone for good. Use Edit instead if only a detail is wrong."
          confirm="Delete"
          danger
          onCancel={() => setAsk(null)}
          onConfirm={async () => {
            await deleteUnsynced(rec.id);
            recordsChanged();
            onClose();
          }}
        />
      )}
      {ask === 'mistake' && (
        <AskReason
          title="Report a mistake"
          body="This record is already with the control room. Tell them what is wrong — a supervisor will correct or void it. Works offline."
          placeholder="What is wrong?"
          confirm="Send report"
          quick={['Wrong plate number', 'Wrong vehicle', 'Wrong violation type', 'Recorded twice', 'Vehicle had a permit']}
          onCancel={() => setAsk(null)}
          onSubmit={(r) => void reportMistake(r)}
        />
      )}
    </div>
  );
}

/* ── patrol (AI) ────────────────────────────────────────────────────────── */
function PatrolTab({ session, onCable, onToast }: { session: Session; onCable: () => void; onToast: (t: { text: string; tone: 'ok' | 'warn' }) => void }) {
  const pack = usePack();
  const s = useSync();
  const now = useNow();
  const [q, setQ] = useState('');
  const query = q.toUpperCase().replace(/[^A-Z0-9]/g, '');
  const matches = useMemo(() => (query.length >= 3 && pack ? pack.watchlist.filter((w) => `${w.plate.code}${w.plate.number}`.includes(query) || w.plate.number.includes(query)) : []), [query, pack]);
  const exemptHit = query.length >= 3 && pack ? (pack.exempt ?? []).find((e) => `${e.plate.code}${e.plate.number}`.includes(query) || e.plate.number.includes(query)) ?? null : null;
  const panel = <PatrolPanel user={session.user} onCable={onCable} onToast={onToast} />;

  if (!pack)
    return (
      <>
        {panel}
        {!CABLE_ONLY && (
          <div className="n-card g-empty">
            <Sparkles size={28} />
            <div>The AI patrol outlook loads the first time this phone is online, then works offline.</div>
            <button className="btn" onClick={() => void refreshFieldPack(true)} disabled={!s.online}>
              <RefreshCw size={15} /> Load now
            </button>
          </div>
        )}
      </>
    );
  const otherArea = pack.area !== session.user.area; // cached for a guard of another area
  const o = otherArea ? null : pack.outlook;
  return (
    <>
      {panel}
      <section className="n-card g-ai-panel">
        <div className="g-ai-head">
          <span className="g-ai-brand">
            <Sparkles size={14} /> AI patrol outlook
          </span>
          <span className="faint" style={{ fontSize: 11 }}>
            updated {ago(pack.at, now)}
            {s.online === false ? ' · offline copy' : ''}
          </span>
        </div>
        {o ? (
          <>
            <div className="g-ai-big">
              <div>
                <div className="kpi-value">{approx(o.next3)}</div>
                <div className="g-tile-label">next 3 hours</div>
              </div>
              <div>
                <div className="kpi-value">{approx(o.next24)}</div>
                <div className="g-tile-label">next 24 hours</div>
              </div>
              <div>
                <div className="kpi-value">{String(o.peakHour).padStart(2, '0')}:00</div>
                <div className="g-tile-label">expected peak</div>
              </div>
            </div>
            <ul className="g-ai-why">
              <li>
                {areaOf(session.user.area)?.label}: {o.count7} violations in the last 7 days ({o.trendPct >= 0 ? <TrendingUp size={13} /> : <TrendingDown size={13} />} {o.trendPct >= 0 ? '+' : ''}
                {o.trendPct}% vs the week before).
              </li>
              {o.topTypes.length > 0 && <li>Most common here: {o.topTypes.map((t) => `${t.label.toLowerCase()} (${t.n})`).join(', ')}.</li>}
              <li>Be visible around {String(o.peakHour).padStart(2, '0')}:00 — presence prevents violations, not only records them.</li>
            </ul>
          </>
        ) : (
          <p className="muted">{otherArea ? 'The outlook for your area loads the next time you sign in online on this phone.' : 'Not enough records in your area yet for an outlook.'}</p>
        )}
        <div className="g-ai-foot">{pack.engine} · forecast from the last 14 days · a supervisor decides deployment</div>
      </section>

      <section className="n-card">
        <div className="g-section-head" style={{ marginTop: 0 }}>
          <h3>
            <Siren size={15} style={{ verticalAlign: '-2px' }} /> Plate watchlist
          </h3>
          <span className="faint" style={{ fontSize: 12 }}>
            {pack.watchlist.length} on the list{pack.exempt?.length ? ` · ${pack.exempt.length} exempt` : ''}
          </span>
        </div>
        <div className="n-search">
          <Search size={16} />
          <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Check a plate (e.g. 72814)" inputMode="text" autoCapitalize="characters" />
        </div>
        {query.length >= 3 ? (
          matches.length ? (
            <div className="g-watch">
              {matches.slice(0, 6).map((w) => (
                <div key={w.key} className="g-watch-row is-hit">
                  <PlateChip plate={w.plate} />
                  <div style={{ flex: 1 }}>
                    <b>{w.count ? `${w.count} violations` : 'Watch list'}</b>
                    <div className="faint" style={{ fontSize: 12 }}>
                      {w.listed && w.count ? `${w.escalation} · ${w.listed}` : w.escalation}
                    </div>
                  </div>
                </div>
              ))}
            </div>
          ) : exemptHit ? (
            <div className="g-note g-note-ok" style={{ marginTop: 10 }}>
              <CheckCircle2 size={15} /> Exempt — {exemptHit.reason || 'on the exempt list'}. Do not fine.
            </div>
          ) : (
            <div className="g-note g-note-ok" style={{ marginTop: 10 }}>
              <CheckCircle2 size={15} /> Not on the watchlist.
            </div>
          )
        ) : (
          <div className="g-watch">
            {pack.watchlist.slice(0, 5).map((w) => (
              <div key={w.key} className="g-watch-row">
                <PlateChip plate={w.plate} />
                <div style={{ flex: 1 }}>
                  <b>{w.count ? `${w.count}×` : 'Watch'}</b> <span className="faint">{w.count ? Object.keys(w.types).map((k) => typeOf(k)?.short ?? k).join(', ') : w.listed}</span>
                  <div className="faint" style={{ fontSize: 12 }}>
                    last {ago(w.last, now)} · {w.escalation}
                  </div>
                </div>
              </div>
            ))}
          </div>
        )}
        <div className="g-ai-foot">You are warned automatically when you enter a watchlisted plate — even offline.</div>
      </section>

      <section className="n-card">
        <div className="g-section-head" style={{ marginTop: 0 }}>
          <h3>City hotspots this week</h3>
        </div>
        <div className="g-hot">
          {pack.hotspots.map((h, i) => (
            <div key={h.areaId} className={`g-hot-row${h.areaId === pack.area ? ' is-mine' : ''}`}>
              <span className="g-hot-rank">{i + 1}</span>
              <div style={{ flex: 1, minWidth: 0 }}>
                <div style={{ fontWeight: 700 }}>{h.label}</div>
                <div className="faint" style={{ fontSize: 12 }}>
                  peak {h.peakWindow} · {h.topTypes.map((t) => t.label.toLowerCase()).join(', ')}
                </div>
              </div>
              <div style={{ textAlign: 'right' }}>
                <b>{h.count7}</b>
                <div className={`g-trend ${h.trendPct >= 0 ? 'up' : 'down'}`}>
                  {h.trendPct >= 0 ? '+' : ''}
                  {h.trendPct}%
                </div>
              </div>
            </div>
          ))}
        </div>
      </section>
    </>
  );
}

/* ── subscription / licence ───────────────────────────────────────────────── */
/** Paste-a-key dialog. Opens from the Settings row, the home banner, and when a blocked action needs a live subscription. */
function SubscriptionSheet({ lic, onClose }: { lic: LicenseStatus; onClose: () => void }) {
  const [key, setKey] = useState('');
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<{ ok: boolean; msg: string } | null>(null);
  const submit = async () => {
    setBusy(true);
    setResult(null);
    const status = await applyKey(key).catch(() => null);
    setBusy(false);
    if (status) setResult({ ok: true, msg: `Subscription active until ${expiryLabel(status.expiry)}.` });
    else setResult({ ok: false, msg: 'That key is not valid. Check you copied all of it, or ask Astrikos for a new one.' });
  };
  return (
    <Sheet title="Subscription" onClose={onClose}>
      <div className={`g-sub-state ${lic.active ? (lic.warning ? 'is-warn' : 'is-ok') : 'is-ended'}`}>
        {lic.active ? <ShieldCheck size={20} /> : <Lock size={20} />}
        <div>
          <strong>{lic.active ? (lic.warning ? `Ends in ${lic.daysLeft} day${lic.daysLeft === 1 ? '' : 's'}` : 'Active') : 'Subscription ended'}</strong>
          <div className="muted" style={{ fontSize: 13 }}>
            {lic.active ? `Your subscription runs until ${expiryLabel(lic.expiry)}.` : `It ended on ${expiryLabel(lic.expiry)}. New fines are paused until you enter a key.`}
          </div>
        </div>
      </div>
      <p className="muted" style={{ margin: '4px 0 0' }}>
        Enter the subscription key from Astrikos to extend your subscription. It works with no internet, and the same key works on all your devices.
      </p>
      <textarea
        className="textarea mono"
        value={key}
        onChange={(e) => (setKey(e.target.value), setResult(null))}
        placeholder="PPL1.…"
        style={{ minHeight: 72, fontSize: 12 }}
        autoCapitalize="none"
        autoCorrect="off"
        spellCheck={false}
      />
      {result && (
        <div className={`g-note ${result.ok ? 'g-note-ok' : 'g-note-danger'}`} style={{ margin: 0 }}>
          {result.ok ? <CheckCircle2 size={15} /> : <AlertTriangle size={15} />} {result.msg}
        </div>
      )}
      <div className="g-sheet-actions">
        <button className="btn btn-lg" onClick={onClose}>
          {result?.ok ? 'Done' : 'Close'}
        </button>
        <button className="btn btn-primary btn-lg" disabled={busy || key.trim().length < 8 || result?.ok} onClick={() => void submit()}>
          {busy ? <Loader2 size={16} className="spin" /> : 'Activate key'}
        </button>
      </div>
    </Sheet>
  );
}

/** A record's details, hidden behind a subscribe prompt once the subscription has ended. */
function SubscribeToSee({ onSubscribe }: { onSubscribe: () => void }) {
  return (
    <div className="g-sub-gate">
      <Lock size={26} />
      <strong>Subscribe to see full details</strong>
      <p className="muted" style={{ margin: 0, fontSize: 13 }}>Your subscription has ended. Renew it to view the full record and issue new fines. Tickets on this device are safe and still hand over to the laptop.</p>
      <button className="btn btn-primary btn-lg" onClick={onSubscribe}>
        <ShieldCheck size={17} /> Subscribe
      </button>
    </div>
  );
}

/* ── settings ───────────────────────────────────────────────────────────── */
/** English / العربية on the sign-in screen (also in Settings → Language). */
function LangSwitch() {
  const lang = useLang();
  return (
    <button className="btn btn-sm g-lang-switch" onClick={() => setLang(lang === 'ar' ? 'en' : 'ar')} translate="no" aria-label={lang === 'ar' ? 'English' : 'العربية'}>
      <Languages size={15} /> {lang === 'ar' ? 'English' : 'العربية'}
    </button>
  );
}

function SettingsTab({ session, onSignOut }: { session: Session; onSignOut: () => void }) {
  const s = useSync();
  const sw = useSw();
  const gpsMode = useGpsMode();
  const theme = useTheme();
  const lang = useLang();
  const [dev, setDev] = useState<{ deviceId: string; name: string } | null>(null);
  const [name, setName] = useState('');
  const [persisted, setPersisted] = useState<boolean | null>(null);
  const [saved, setSaved] = useState(false);
  const [askMode, setAskMode] = useState<'online' | 'offline' | null>(null);
  const [qa, setQa] = useState(false);
  const [subOpen, setSubOpen] = useState(false);
  const lic = useLicense();
  useEffect(() => void refreshLicense(), []);
  const appKind = NATIVE_APP ? 'Android app' : isStandalone() ? 'Home Screen app' : 'Web app in the browser';
  useEffect(() => {
    void deviceInfo().then((d) => {
      setDev(d);
      setName(d.name);
    });
    void navigator.storage?.persisted?.().then(setPersisted).catch(() => setPersisted(null));
  }, []);
  return (
    <>
      <section className="n-card g-settings">
        <div className="g-profile">
          <div className="g-avatar is-lg">
            {session.user.name
              .split(' ')
              .map((p) => p[0])
              .slice(0, 2)
              .join('')}
          </div>
          <div style={{ flex: 1 }}>
            <div style={{ fontWeight: 700, fontSize: 16 }}>{session.user.name}</div>
            <div className="muted">
              {session.user.id} · {areaOf(session.user.area)?.label ?? 'All areas'}
            </div>
          </div>
          {session.offline ? <span className="chip chip-warning">offline sign-in</span> : <span className="chip chip-success">verified</span>}
        </div>
      </section>

      <div className="n-group-label">Connection</div>
      <section className="n-card n-group">
        <div className="n-row">
          <div className="n-row-icon">{CABLE_ONLY ? <WifiOff size={18} /> : <Wifi size={18} />}</div>
          <div className="n-row-main">
            <div className="n-row-title" id="online-switch">
              Online
            </div>
            <div className="n-row-sub">
              {CABLE_ONLY_BUILD
                ? 'This app always works offline — tickets go to the laptop by USB cable.'
                : CABLE_ONLY
                  ? 'Off — works with no internet. Records stay on this phone until you send them to the laptop by cable.'
                  : 'On — records upload to the control room when there is internet. Send to laptop by cable works too.'}
            </div>
          </div>
          <Toggle on={!CABLE_ONLY} disabled={CABLE_ONLY_BUILD} labelledBy="online-switch" onChange={(on) => setAskMode(on ? 'online' : 'offline')} />
        </div>
      </section>

      <div className="n-group-label">Subscription</div>
      <section className="n-card n-group">
        <button className="n-row pn-row-btn" onClick={() => setSubOpen(true)}>
          <div className="n-row-icon">{lic.active ? <ShieldCheck size={18} color={lic.warning ? 'var(--app-warning)' : 'var(--app-success)'} /> : <Lock size={18} color="var(--app-danger)" />}</div>
          <div className="n-row-main">
            <div className="n-row-title">{lic.active ? (lic.warning ? `Ends in ${lic.daysLeft} day${lic.daysLeft === 1 ? '' : 's'}` : 'Active') : 'Subscription ended'}</div>
            <div className="n-row-sub">
              {lic.active ? `Your subscription will stop on ${expiryLabel(lic.expiry)}.` : `Ended ${expiryLabel(lic.expiry)} — new fines are paused. Tap to enter a key.`}
            </div>
          </div>
          <ChevronRight size={16} className="faint" />
        </button>
      </section>

      <div className="n-group-label">Help & version</div>
      <section className="n-card n-group">
        <button className="n-row pn-row-btn" onClick={() => setQa(true)}>
          <div className="n-row-icon">
            <HelpCircle size={18} />
          </div>
          <div className="n-row-main">
            <div className="n-row-title">Q&amp;A</div>
            <div className="n-row-sub">How to use the app — recording, fines, printer, cable, patrol</div>
          </div>
          <ChevronRight size={16} className="faint" />
        </button>
        <div className="n-row">
          <div className="n-row-icon">
            <BadgeInfo size={18} />
          </div>
          <div className="n-row-main">
            <div className="n-row-title">Version</div>
            <div className="n-row-sub">
              {appKind} · {CABLE_ONLY ? 'offline' : 'online'} · build {buildLabel()}
            </div>
          </div>
          <div className="n-row-value g-version">{APP_VERSION_NUMBER}</div>
        </div>
      </section>

      <div className="n-group-label">Location</div>
      <section className="n-card n-group">
        <div className="n-row">
          <div className="n-row-icon">{gpsMode === 'demo' ? <FlaskConical size={18} /> : <Crosshair size={18} />}</div>
          <div className="n-row-main">
            <div className="n-row-title">GPS source</div>
            <div className="n-row-sub">{gpsMode === 'demo' ? 'Demo position in your Abu Dhabi patrol area (labelled DEMO everywhere)' : "This phone's GPS receiver"}</div>
          </div>
        </div>
        <div className="n-segment n-segment-in">
          <button className={gpsMode === 'demo' ? 'is-on' : ''} onClick={() => setGpsMode('demo')}>
            Demo (Abu Dhabi)
          </button>
          <button className={gpsMode === 'real' ? 'is-on' : ''} onClick={() => setGpsMode('real')}>
            Real GPS
          </button>
        </div>
        {wasAutoSwitched() && gpsMode === 'demo' && (
          <div className="g-note g-note-info" style={{ margin: '0 14px 14px' }}>
            <Info size={15} /> This phone's GPS is outside the UAE, so the demo position is used.
          </div>
        )}
      </section>

      <PrinterSettingsSection officerName={session.user.name} officerId={session.user.id} />
      <FineScheduleSection role={session.user.role} />

      <div className="n-group-label">This device</div>
      <section className="n-card n-group">
        <div className="n-row n-row-col">
          <label htmlFor="dn" className="n-row-title">
            Device name <span className="faint">(shown on the dashboard)</span>
          </label>
          <div style={{ display: 'flex', gap: 8, width: '100%' }}>
            <input id="dn" className="input" value={name} placeholder={platformLabel().label} onChange={(e) => (setName(e.target.value), setSaved(false))} />
            <button
              className="btn"
              onClick={async () => {
                await renameDevice(name);
                await connectSocket();
                setSaved(true);
              }}
            >
              {saved ? <CheckCircle2 size={16} /> : 'Save'}
            </button>
          </div>
        </div>
        {CABLE_ONLY ? (
          <InfoRow label="Hand-over" value="USB cable only — no internet" good />
        ) : (
          <InfoRow label="Server" value={`${s.online ? 'Reachable' : s.online === false ? 'Not reachable' : 'Checking'}${s.socket ? ' · live' : ''}`} />
        )}
        {!NATIVE_APP && (
          <>
            <InfoRow label="App files on phone" value={sw.offlineReady ? 'Ready — opens without internet' : 'Not ready (open once online over https)'} good={sw.offlineReady} />
            <InfoRow label="Installed" value={isStandalone() ? 'Yes — Home Screen app' : 'No — in the browser'} good={isStandalone()} />
          </>
        )}
        <InfoRow label="Storage" value={persisted ? 'Protected from clean-up' : persisted === false ? 'Standard' : 'Unknown'} />
        <InfoRow label="Device id" value={`${dev?.deviceId.slice(0, 8) ?? '…'}…`} mono />
      </section>

      <div className="n-group-label">Language</div>
      <section className="n-card n-group">
        <div className="n-segment n-segment-in" style={{ marginTop: 14 }}>
          <button className={lang === 'en' ? 'is-on' : ''} onClick={() => setLang('en')} translate="no">
            English
          </button>
          <button className={lang === 'ar' ? 'is-on' : ''} onClick={() => setLang('ar')} translate="no">
            العربية
          </button>
        </div>
        <p className="faint" style={{ fontSize: 12, margin: '8px 0 12px' }}>
          Penalty notices always print in English and Arabic.
        </p>
      </section>

      <div className="n-group-label">Appearance</div>
      <section className="n-card n-group">
        <div className="n-segment n-segment-in" style={{ marginTop: 14 }}>
          <button className={theme === 'dark' ? 'is-on' : ''} onClick={() => applyTheme('dark')}>
            <Moon size={15} /> Dark
          </button>
          <button className={theme === 'light' ? 'is-on' : ''} onClick={() => applyTheme('light')}>
            <Sun size={15} /> Light
          </button>
        </div>
      </section>

      <button className="btn btn-lg btn-block n-secondary" style={{ marginTop: 6 }} onClick={onSignOut}>
        <LogOut size={17} /> Sign out
      </button>
      <p className="faint" style={{ fontSize: 12, textAlign: 'center', margin: '8px 0 0' }}>
        Signing out keeps unsent records on the phone; they still upload for the guard who recorded them.
      </p>
      <p className="faint" style={{ fontSize: 11, textAlign: 'center', margin: '14px 0 0' }}>
        <Clock size={11} style={{ verticalAlign: '-1px' }} /> Park Patrol {APP_VERSION} · Astrikos
      </p>

      {qa && <HelpQA onClose={() => setQa(false)} />}
      {subOpen && <SubscriptionSheet lic={lic} onClose={() => setSubOpen(false)} />}
      {askMode && (
        <Confirm
          title={askMode === 'offline' ? 'Switch to offline mode?' : 'Go online?'}
          body={
            askMode === 'offline'
              ? 'The app restarts and stops using the internet. Records not uploaded yet stay on this phone — send them to the laptop by cable.'
              : 'The app restarts and uploads records to the control room whenever there is internet. If it asks, sign in once while online.'
          }
          confirm={askMode === 'offline' ? 'Work offline' : 'Go online'}
          onConfirm={() => setOfflineMode(askMode === 'offline')}
          onCancel={() => setAskMode(null)}
        />
      )}
    </>
  );
}

/** An on/off switch (role="switch") — Settings → Online. */
function Toggle({ on, disabled, labelledBy, onChange }: { on: boolean; disabled?: boolean; labelledBy: string; onChange: (on: boolean) => void }) {
  return (
    <button type="button" role="switch" aria-checked={on} aria-labelledby={labelledBy} aria-label="Online" className={`g-toggle${on ? ' is-on' : ''}`} disabled={disabled} onClick={() => onChange(!on)}>
      <span className="g-toggle-knob" />
    </button>
  );
}

function InfoRow({ label, value, good, mono }: { label: string; value: string; good?: boolean; mono?: boolean }) {
  return (
    <div className="n-row">
      <div className="n-row-main">
        <div className="n-row-sub">{label}</div>
      </div>
      <div className={`n-row-value${good ? ' is-good' : ''}${mono ? ' mono' : ''}`}>{value}</div>
    </div>
  );
}

