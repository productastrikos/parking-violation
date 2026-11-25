/**
 * What the guard sees while the device is plugged into the laptop: the USB
 * dock's progress and result (src/guard/cable/dock.ts). Android app only —
 * renders nothing elsewhere or when there is nothing to say.
 */
import { AlertTriangle, CheckCircle2, Loader2, Usb, X } from 'lucide-react';
import { NATIVE_APP } from '../lib/api';
import { dismissDock, useDock } from './cable/dock';
import { HOT_C, useDeviceHealth } from './offline/health';

export function DockBanner() {
  const d = useDock();
  const health = useDeviceHealth();
  if (!NATIVE_APP) return null;
  // Batteries stop charging above about 45 °C — common after a midday patrol in summer.
  const hot = d.usb?.connected && (health?.batteryTempC ?? 0) >= HOT_C ? (
    <div className="g-dock-sub">
      <b>Battery {health!.batteryTempC!.toFixed(0)} °C — too hot to charge.</b> The handover still works; let the device cool indoors for 15 minutes to charge.
    </div>
  ) : null;

  if (d.phase === 'connecting' || d.phase === 'sending') {
    const done = d.sent + d.already + d.failed;
    return (
      <div className="g-banner g-banner-info g-dock" role="status" aria-live="polite">
        <Loader2 size={16} className="spin" />
        <div className="g-dock-main">
          <div>{d.phase === 'connecting' ? d.message : d.total ? `Sending to ${d.hub} — ${Math.min(done + 1, d.total)} of ${d.total}` : d.message}</div>
          {d.phase === 'sending' && d.total > 0 && (
            <div className="g-dock-bar" aria-hidden>
              <span style={{ width: `${Math.round((done / d.total) * 100)}%` }} />
            </div>
          )}
          <div className="g-dock-sub">Keep the cable plugged in.</div>
          {hot}
        </div>
      </div>
    );
  }
  if (d.phase === 'done' || d.phase === 'error') {
    const ok = d.phase === 'done' && !d.failed;
    return (
      <div className={`g-banner ${ok ? 'g-banner-ok' : 'g-banner-warn'} g-dock`} role="status" aria-live="polite">
        {ok ? <CheckCircle2 size={16} /> : <AlertTriangle size={16} />}
        <div className="g-dock-main">
          <div>{d.phase === 'done' ? `Handed over to ${d.hub}` : 'Handover stopped'}</div>
          <div className="g-dock-sub">{d.message}</div>
          {hot}
        </div>
        <button className="icon-btn g-dock-x" onClick={dismissDock} aria-label="Hide">
          <X size={16} />
        </button>
      </div>
    );
  }
  if (d.usb?.connected) {
    return (
      <div className="g-banner g-banner-info g-dock" role="status">
        <Usb size={16} />
        <div className="g-dock-main">
          <div>USB cable connected</div>
          <div className="g-dock-sub">
            {d.usb.debugging
              ? 'Waiting for the laptop… If nothing happens, open Park Patrol on the laptop and check the device is listed under "Devices on USB".'
              : 'Automatic handover needs USB debugging switched on for this device (Settings → Developer options). Ask your supervisor.'}
          </div>
        </div>
      </div>
    );
  }
  return null;
}
