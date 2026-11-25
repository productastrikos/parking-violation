/**
 * The USB dock on the dashboard — devices plugged into THIS laptop, handed
 * over automatically (server/lib/dock.js, src/guard/cable/dock.ts).
 *
 *   DockSection  inside "Receive from phone": each device on the cable with
 *                what is happening, Sync now / Install app, the automatic
 *                switch and the handover log
 *   DockToast    a corner card that appears on its own while a device hands
 *                over, and confirms what arrived — no clicking needed
 *   dockBadge    how many devices are on the cable (for the header button)
 */
import { useEffect, useState } from 'react';
import { AlertTriangle, CheckCircle2, Download, Loader2, RefreshCw, Smartphone, Usb, X } from 'lucide-react';
import type { DockDevice, Handover } from '../lib/api';
import type { Live } from './useLive';
import { useToast } from './parts';

const busyPhases = new Set(['checking', 'waking', 'syncing', 'installing']);
/** Storage and battery, as the device reported them: warnings at 75 % / 90 % storage used and above 45 °C. */
function HealthLine({ h }: { h: DockDevice['health'] }) {
  if (!h) return null;
  const used = h.storageTotal && h.storageFree != null ? 1 - h.storageFree / h.storageTotal : null;
  const gb = (b?: number) => (b == null ? '' : `${(b / 1024 ** 3).toFixed(1)} GB`);
  const parts: { text: string; tone?: 'warn' | 'bad' }[] = [];
  if (used != null) parts.push({ text: `Storage ${Math.round(used * 100)}% used (${gb(h.storageFree)} free)`, tone: used >= 0.9 ? 'bad' : used >= 0.75 ? 'warn' : undefined });
  if (h.batteryPct != null) parts.push({ text: `Battery ${h.batteryPct}%${h.charging ? ' · charging' : ''}` });
  if (h.batteryTempC != null) parts.push({ text: `${h.batteryTempC.toFixed(0)} °C${h.batteryTempC >= 45 ? ' — too hot to charge, let it cool' : ''}`, tone: h.batteryTempC >= 45 ? 'warn' : undefined });
  if (h.tickets != null) parts.push({ text: `${h.tickets} tickets kept on the device` });
  return (
    <div className="dock-health">
      {parts.map((p, i) => (
        <span key={i} className={p.tone ? `is-${p.tone}` : ''}>
          {p.text}
        </span>
      ))}
    </div>
  );
}

const name = (d: DockDevice) => d.label || [d.manufacturer, d.model].filter(Boolean).join(' ') || d.serial;
const time = (t: number) => new Date(t).toLocaleString('en-GB', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' });

function PhaseIcon({ d }: { d: DockDevice }) {
  if (busyPhases.has(d.phase)) return <Loader2 size={17} className="spin" />;
  if (d.phase === 'done') return <CheckCircle2 size={17} />;
  if (d.phase === 'error' || d.phase === 'warning' || d.phase === 'unauthorized' || d.phase === 'no-app') return <AlertTriangle size={17} />;
  return <Smartphone size={17} />;
}
const tone = (d: DockDevice) => (d.phase === 'done' ? 'is-ok' : d.phase === 'error' || d.phase === 'warning' || d.phase === 'unauthorized' || d.phase === 'no-app' ? 'is-warn' : busyPhases.has(d.phase) ? 'is-busy' : '');

function Progress({ d }: { d: DockDevice }) {
  const p = d.progress;
  if (d.phase !== 'syncing' || !p?.total) return null;
  const done = p.created + p.duplicate + p.failed;
  return (
    <div className="dock-bar" aria-hidden>
      <span style={{ width: `${Math.round((done / p.total) * 100)}%` }} />
    </div>
  );
}

export const dockBadge = (live: Live) => live.dock?.devices.length ?? 0;
export const dockBusy = (live: Live) => Boolean(live.dock?.devices.some((d) => busyPhases.has(d.phase)));

export function DockSection({ live }: { live: Live }) {
  const toast = useToast();
  const [busy, setBusy] = useState<string | null>(null);
  const dock = live.dock;
  if (!dock) return null;

  async function act(serial: string, what: 'sync' | 'install') {
    setBusy(`${what}:${serial}`);
    try {
      if (what === 'sync') await live.dockSync(serial);
      else await live.dockInstall(serial);
    } catch (e) {
      toast((e as Error).message, 'error');
    } finally {
      setBusy(null);
    }
  }

  return (
    <section className="dock-section">
      <div className="dock-head">
        <div>
          <h4>
            <Usb size={16} /> Devices on USB — automatic
          </h4>
          <div className="faint">Plug a guard's Android device into this laptop: its tickets, photos, fines and patrol reports come in by themselves. The device keeps everything in its Archive.</div>
        </div>
        <label className="dock-switch" title="Hand over automatically when a device is plugged in">
          <input type="checkbox" checked={dock.auto} disabled={!dock.adb.found} onChange={(e) => void live.setDockAuto(e.target.checked).catch((err) => toast((err as Error).message, 'error'))} />
          <span>Automatic</span>
        </label>
      </div>

      {!dock.adb.found ? (
        <div className="dock-empty is-warn">
          <AlertTriangle size={16} />
          <span>{dock.adb.error ?? 'USB tools not available on this laptop.'} Use the pictures below instead.</span>
        </div>
      ) : dock.devices.length === 0 ? (
        <div className="dock-empty">
          <Usb size={16} />
          <span>
            No device on the cable. Plug one in — it appears here within a few seconds. (First time: on the device, switch on <b>USB debugging</b> and tap <b>Allow</b>, ticking “Always allow from this computer”.)
          </span>
        </div>
      ) : (
        <div className="dock-devices">
          {dock.devices.map((d) => (
            <div key={d.serial} className={`dock-device ${tone(d)}`}>
              <span className="dock-icon">
                <PhaseIcon d={d} />
              </span>
              <div className="dock-main">
                <div className="dock-top">
                  <b>{name(d)}</b>
                  {d.guard && <span className="chip">{d.guard.name}</span>}
                  {d.android && <span className="faint">Android {d.android}</span>}
                  {d.appVersion && <span className="faint">app {d.appVersion}</span>}
                </div>
                <div className="dock-msg">{d.message}</div>
                <Progress d={d} />
                <HealthLine h={d.health} />
              </div>
              <div className="dock-actions">
                {d.phase === 'no-app' && dock.apk && (
                  <button className="btn btn-sm btn-primary" disabled={busy !== null} onClick={() => void act(d.serial, 'install')}>
                    {busy === `install:${d.serial}` ? <Loader2 size={14} className="spin" /> : <Download size={14} />} Install app
                  </button>
                )}
                {d.appInstalled && d.state === 'device' && !busyPhases.has(d.phase) && (
                  <button className="btn btn-sm" disabled={busy !== null} onClick={() => void act(d.serial, 'sync')}>
                    {busy === `sync:${d.serial}` ? <Loader2 size={14} className="spin" /> : <RefreshCw size={14} />} Sync now
                  </button>
                )}
              </div>
            </div>
          ))}
        </div>
      )}

      {live.handovers.length > 0 && (
        <details className="dock-log">
          <summary>Handover log — last {live.handovers.length}</summary>
          <table className="table dock-table">
            <thead>
              <tr>
                <th>When</th>
                <th>Device</th>
                <th>Guard</th>
                <th>New</th>
                <th>Already here</th>
                <th>Patrols</th>
                <th>Result</th>
              </tr>
            </thead>
            <tbody>
              {live.handovers.map((h) => (
                <tr key={h.id}>
                  <td>{time(h.at)}</td>
                  <td>{h.device}</td>
                  <td>{h.guard?.name ?? '—'}</td>
                  <td>{h.sent}</td>
                  <td>{h.duplicate}</td>
                  <td>{h.patrols}</td>
                  <td>
                    <span className={`chip ${h.result === 'ok' ? 'chip-success' : 'chip-warning'}`} title={h.note}>
                      {h.result === 'ok' ? 'Complete' : h.result === 'partial' ? `${h.failed} not read` : 'Interrupted'}
                    </span>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </details>
      )}
    </section>
  );
}

/** Corner card: shows itself while a device hands over, then confirms what arrived. */
export function DockToast({ live, onOpen }: { live: Live; onOpen: () => void }) {
  const [hidden, setHidden] = useState<Record<string, string>>({});
  const [, tick] = useState(0);
  const devices = live.dock?.devices ?? [];
  // A finished handover's card hides itself after 12 s (it stays in the log).
  useEffect(() => {
    const t = setInterval(() => tick((n) => n + 1), 2000);
    return () => clearInterval(t);
  }, []);
  const key = (d: DockDevice) => `${d.phase}:${d.last?.at ?? ''}:${d.message}`;
  const shown = devices.filter((d) => {
    if (hidden[d.serial] === key(d)) return false;
    if (d.phase === 'done' && d.last && Date.now() - d.last.at > 12_000) return false;
    return ['unauthorized', 'no-app', 'waking', 'syncing', 'done', 'warning', 'error', 'installing'].includes(d.phase);
  });
  if (!shown.length) return null;
  return (
    <div className="dock-toasts" role="status" aria-live="polite">
      {shown.map((d) => (
        <div key={d.serial} className={`dock-toast ${tone(d)}`}>
          <span className="dock-icon">
            <PhaseIcon d={d} />
          </span>
          <button className="dock-toast-main" onClick={onOpen}>
            <b>{d.phase === 'done' ? `Received from ${name(d)}` : name(d)}</b>
            <span>{d.message}</span>
            <Progress d={d} />
          </button>
          <button className="icon-btn" aria-label="Hide" onClick={() => setHidden((h) => ({ ...h, [d.serial]: key(d) }))}>
            <X size={15} />
          </button>
        </div>
      ))}
    </div>
  );
}

export type { Handover };
