/**
 * Signed penalty notices. Each device makes its own signing key once (ECDSA
 * P-256, WebCrypto; the private key is NOT extractable and never leaves this
 * device's storage). When a notice is issued, the device signs the text of its
 * QR code; the QR code then carries "Verify: PPN1.<device>.<signature>".
 *
 * The laptop learns each device's PUBLIC key at the USB handover
 * (src/guard/cable/dock.ts → /api/dock/device/hello) and checks a scanned
 * notice: Violations → Verify notice (server: /api/notices/verify).
 * A changed amount, plate or date, or a home-made notice, fails the check.
 */
import { noticeQrLines, type Notice } from '../../lib/notice';
import { kvGet, kvSet } from './db';
import { deviceInfo } from './device';

interface StoredKey {
  privateKey: CryptoKey;
  jwk: JsonWebKey;
}
const ALG = { name: 'ECDSA', namedCurve: 'P-256' } as const;
let keyP: Promise<StoredKey | null> | null = null;

function deviceKey() {
  keyP ??= (async () => {
    try {
      const saved = await kvGet<StoredKey>('noticeKey');
      if (saved?.privateKey && saved.jwk) return saved;
      const kp = (await crypto.subtle.generateKey(ALG, false, ['sign', 'verify'])) as CryptoKeyPair;
      const jwk = await crypto.subtle.exportKey('jwk', kp.publicKey);
      const k = { privateKey: kp.privateKey, jwk: { kty: jwk.kty, crv: jwk.crv, x: jwk.x, y: jwk.y } };
      await kvSet('noticeKey', k);
      return k;
    } catch {
      return null; // no WebCrypto (insecure context): notices print unsigned, as before
    }
  })();
  return keyP;
}

/** Short device id printed in the code: the first 8 characters of the device id. */
export const keyIdOf = (deviceId: string) => deviceId.replace(/-/g, '').slice(0, 8).toUpperCase();

/** This device's public key, for the laptop. */
export async function noticePublicKey() {
  const k = await deviceKey();
  if (!k) return null;
  return { kid: keyIdOf((await deviceInfo()).deviceId), jwk: k.jwk };
}

const b64url = (b: Uint8Array) => btoa(String.fromCharCode(...b)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

/** The notice with its signature (unchanged if it already has one, or if signing is not possible). */
export async function signNotice(n: Notice): Promise<Notice> {
  if (n.verify || n.specimen) return n;
  const k = await deviceKey();
  if (!k) return n;
  try {
    const msg = ['PPN1', ...noticeQrLines(n)].join('\n');
    const sig = new Uint8Array(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, k.privateKey, new TextEncoder().encode(msg)));
    return { ...n, verify: `PPN1.${keyIdOf((await deviceInfo()).deviceId)}.${b64url(sig)}` };
  } catch {
    return n;
  }
}
