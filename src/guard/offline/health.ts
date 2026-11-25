/**
 * Device health (Android app): free storage and the battery, from the native
 * Dock plugin (DockPlugin.java → health()). Sent to the laptop at every USB
 * handover (fleet view on the dashboard) and used for the guard's warnings:
 *   storage  "running low" at 75 % used, "almost full" at 90 % — tickets are
 *            never deleted on the device, so space only ever goes down
 *   battery  above 45 °C the battery stops charging: "let it cool first"
 */
import { useEffect, useState } from 'react';
import { registerPlugin } from '@capacitor/core';
import { NATIVE_APP } from '../../lib/api';
import { allRecords } from './db';

export interface DeviceHealth {
  storageFree?: number;
  storageTotal?: number;
  batteryPct?: number;
  batteryTempC?: number;
  charging?: boolean;
  model?: string;
  android?: string;
  /** Tickets on this device (all, and of those archived = already on the laptop). */
  tickets?: number;
  archived?: number;
  at: number;
}
const Dock = registerPlugin<{ health(): Promise<Omit<DeviceHealth, 'at'>> }>('Dock');

export const STORAGE_WARN = 0.75;
export const STORAGE_CRITICAL = 0.9;
export const HOT_C = 45;

export async function deviceHealth(): Promise<DeviceHealth | null> {
  if (!NATIVE_APP) return null;
  try {
    const h = await Dock.health();
    const recs = await allRecords();
    return { ...h, tickets: recs.length, archived: recs.filter((r) => r.archivedAt).length, at: Date.now() };
  } catch {
    return null;
  }
}

export const usedShare = (h: DeviceHealth | null) => (h?.storageTotal && h.storageFree != null ? 1 - h.storageFree / h.storageTotal : null);
export const gb = (b?: number) => (b == null ? '—' : `${(b / 1024 ** 3).toFixed(1)} GB`);

/** Re-read every 10 minutes (and when asked). */
export function useDeviceHealth() {
  const [h, setH] = useState<DeviceHealth | null>(null);
  useEffect(() => {
    if (!NATIVE_APP) return;
    let live = true;
    const read = () => void deviceHealth().then((x) => live && setH(x));
    read();
    const t = setInterval(read, 10 * 60_000);
    return () => {
      live = false;
      clearInterval(t);
    };
  }, []);
  return h;
}
