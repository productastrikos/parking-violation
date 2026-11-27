/**
 * Subscription / licence — offline, and forge-proof.
 *
 * A subscription KEY is a token `PPL1.<payload>.<signature>` signed by
 * Astrikos's private key (scripts/license-key.mjs). The device verifies it with
 * the baked-in PUBLIC key (licenseKey.ts) and reads the expiry date from inside
 * it. No internet is needed, and nobody can forge a key or push the date out
 * without the private key — that is the real, unbreakable part (ECDSA P-256).
 *
 * What the device does at expiry (the customer's rules):
 *   • before expiry  — normal; a banner counts down in the last 30 days.
 *   • after expiry   — NEW fines are blocked, and record details are hidden
 *                      behind "Subscribe to see more". Nothing is deleted:
 *                      tickets already on the device still hand over by cable.
 * One key works on ALL of a customer's devices (their choice).
 *
 * Tamper notes. The stored token is re-verified from scratch on every load, so
 * editing it in storage fails the signature check. A high-water clock mark
 * resists setting the device clock back to dodge expiry. A determined attacker
 * can still PATCH the app itself — no client check can stop that — but without
 * the private key they cannot mint or extend a valid key, which is the point.
 */
import { kvGet, kvSet } from './db';
import { LICENSE_PUBLIC_JWK } from './licenseKey';

/** A fresh install is licensed until this date; a pasted key replaces it. (yyyy-mm-dd, end of day UTC.) */
const DEFAULT_EXPIRY = Date.parse('2027-01-31T23:59:59.999Z');
/** The last 30 days before expiry show a countdown and start the "subscribe to see more" nudges. */
export const WARN_DAYS = 30;
const DAY = 86_400_000;
const ALG = { name: 'ECDSA', namedCurve: 'P-256' } as const;
const SIGN = { name: 'ECDSA', hash: 'SHA-256' } as const;

export interface LicenseStatus {
  /** Effective expiry (ms). The token's date if a valid key is stored, else the built-in date. */
  expiry: number;
  /** Is the subscription still valid right now? */
  active: boolean;
  /** Whole days left (negative once expired). */
  daysLeft: number;
  /** In the 30-day run-up to expiry (still active). */
  warning: boolean;
  /** A valid customer key is stored (vs. the built-in trial date). */
  keyed: boolean;
}

const unb64url = (s: string) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));

let pubP: Promise<CryptoKey | null> | null = null;
function publicKey() {
  pubP ??= crypto.subtle.importKey('jwk', LICENSE_PUBLIC_JWK as JsonWebKey, ALG, false, ['verify']).catch(() => null);
  return pubP;
}

/** Verify a pasted key and read its expiry. Returns null if it is not a genuine Astrikos key. */
export async function parseKey(token: string): Promise<{ expiry: number } | null> {
  const [tag, body, sig] = (token || '').trim().split('.');
  if (tag !== 'PPL1' || !body || !sig) return null;
  const pub = await publicKey();
  if (!pub) return null;
  try {
    const ok = await crypto.subtle.verify(SIGN, pub, unb64url(sig), new TextEncoder().encode(body));
    if (!ok) return null;
    const p = JSON.parse(new TextDecoder().decode(unb64url(body))) as { v: number; exp: number };
    if (p.v !== 1 || typeof p.exp !== 'number') return null;
    return { expiry: p.exp };
  } catch {
    return null;
  }
}

/** Highest wall-clock time ever seen, so winding the device clock back cannot un-expire a key. */
async function clockNow(): Promise<number> {
  const now = Date.now();
  const seen = (await kvGet<number>('clockHWM')) ?? 0;
  if (now > seen) {
    await kvSet('clockHWM', now);
    return now;
  }
  return seen; // clock went backwards — judge expiry by the latest time we ever saw
}

let cache: LicenseStatus | null = null;
const listeners = new Set<() => void>();
function emit() {
  listeners.forEach((l) => l());
}

/** Recompute from the stored key (re-verifying its signature) and the clock. */
export async function refreshLicense(): Promise<LicenseStatus> {
  const token = await kvGet<string>('license');
  const parsed = token ? await parseKey(token) : null;
  if (token && !parsed) await kvSet('license', ''); // a stored key that no longer verifies is dropped
  const expiry = parsed?.expiry ?? DEFAULT_EXPIRY;
  const now = await clockNow();
  const daysLeft = Math.floor((expiry - now) / DAY);
  cache = { expiry, active: now <= expiry, daysLeft, warning: now <= expiry && expiry - now <= WARN_DAYS * DAY, keyed: Boolean(parsed) };
  emit();
  return cache;
}

/** Store a pasted key if it is genuine; returns the new status, or null if the key is invalid. */
export async function applyKey(token: string): Promise<LicenseStatus | null> {
  const parsed = await parseKey(token);
  if (!parsed) return null;
  await kvSet('license', token.trim());
  return refreshLicense();
}

/** Synchronous snapshot for React (updated by refreshLicense). Optimistic until the first refresh. */
export function licenseSnapshot(): LicenseStatus {
  return cache ?? { expiry: DEFAULT_EXPIRY, active: Date.now() <= DEFAULT_EXPIRY, daysLeft: Math.floor((DEFAULT_EXPIRY - Date.now()) / DAY), warning: false, keyed: false };
}
export function subscribeLicense(l: () => void) {
  listeners.add(l);
  return () => void listeners.delete(l);
}

/** Start the licence check in the background (after sign-in). */
export function warmUpLicense() {
  void refreshLicense();
}

export const expiryLabel = (ms: number) => new Date(ms).toLocaleDateString(undefined, { day: 'numeric', month: 'long', year: 'numeric' });

/* For scripts/test/license.mjs: drive the licence from the console of a running app. */
(globalThis as { __ppLicense?: Record<string, unknown> }).__ppLicense = {
  status: () => refreshLicense(),
  apply: (token: string) => applyKey(token),
  parse: (token: string) => parseKey(token),
  clear: async () => {
    await kvSet('license', '');
    return refreshLicense();
  },
};
