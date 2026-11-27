/**
 * Park Patrol — subscription key tool (Astrikos only; keep OFF the devices).
 *
 * The guard app accepts a subscription key ONLY if it is signed by Astrikos's
 * private key. The private key lives in licensing/park-patrol-license.key.json
 * (git-ignored — BACK IT UP; if it is lost, no new keys can ever be made). The
 * matching PUBLIC key is baked into the app (src/guard/offline/licenseKey.ts),
 * so a device can verify a key with no internet. Nobody can forge or extend a
 * key without the private key: that is the real protection (ECDSA P-256).
 *
 *   node scripts/license-key.mjs init                 # make the keypair once (prints the public key to paste into the app)
 *   node scripts/license-key.mjs issue 2027-01-31     # a key that works until 31 Jan 2027 (end of that day, UTC)
 *   node scripts/license-key.mjs issue 2027-01-31 "Abu Dhabi — 25 devices"   # with a note shown nowhere on device, kept in the ledger
 *   node scripts/license-key.mjs verify PPL1.xxx.yyy  # check a key and show its expiry
 *
 * Every issued key is appended to licensing/issued-keys.log (a ledger). One key
 * works on ALL of the customer's devices (the user's choice), so issue per
 * customer and per renewal.
 */
import fs from 'node:fs';
import path from 'node:path';
import { webcrypto as crypto } from 'node:crypto';

const root = path.resolve(import.meta.dirname, '..');
const dir = path.join(root, 'licensing');
const keyFile = path.join(dir, 'park-patrol-license.key.json');
const ledger = path.join(dir, 'issued-keys.log');
const ALG = { name: 'ECDSA', namedCurve: 'P-256' };
const SIGN = { name: 'ECDSA', hash: 'SHA-256' };

const b64url = (buf) => Buffer.from(buf).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const unb64url = (s) => Buffer.from(s.replace(/-/g, '+').replace(/_/g, '/'), 'base64');

async function loadPrivate() {
  if (!fs.existsSync(keyFile)) {
    console.error(`\n  No signing key yet. Run:  node scripts/license-key.mjs init\n`);
    process.exit(1);
  }
  const { privateJwk } = JSON.parse(fs.readFileSync(keyFile, 'utf8'));
  return crypto.subtle.importKey('jwk', privateJwk, ALG, false, ['sign']);
}

/** 23:59:59.999 UTC on the given yyyy-mm-dd — the key works through the whole of that day. */
function endOfDay(dateStr) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) throw new Error(`date must be yyyy-mm-dd, got "${dateStr}"`);
  const t = Date.parse(`${dateStr}T23:59:59.999Z`);
  if (Number.isNaN(t)) throw new Error(`not a real date: ${dateStr}`);
  return t;
}

async function init() {
  fs.mkdirSync(dir, { recursive: true });
  if (fs.existsSync(keyFile)) {
    console.error(`\n  A signing key already exists at ${keyFile}.\n  Delete it ONLY if you want to invalidate every key ever issued, then rebuild the app.\n`);
    process.exit(1);
  }
  const kp = await crypto.subtle.generateKey(ALG, true, ['sign', 'verify']);
  const privateJwk = await crypto.subtle.exportKey('jwk', kp.privateKey);
  const publicJwk = await crypto.subtle.exportKey('jwk', kp.publicKey);
  fs.writeFileSync(keyFile, JSON.stringify({ privateJwk, publicJwk, createdAt: new Date().toISOString() }, null, 2));
  const pub = { kty: publicJwk.kty, crv: publicJwk.crv, x: publicJwk.x, y: publicJwk.y };
  console.log(`\n  Signing key written to ${keyFile}`);
  console.log(`  >>> BACK THIS FILE UP somewhere safe and private. If it is lost, no new keys can be made.\n`);
  console.log(`  Paste this PUBLIC key into src/guard/offline/licenseKey.ts (it is safe to commit):\n`);
  console.log(`export const LICENSE_PUBLIC_JWK = ${JSON.stringify(pub)};\n`);
}

async function issue(dateStr, note = '') {
  const key = await loadPrivate();
  const exp = endOfDay(dateStr);
  const payload = { v: 1, exp, plan: 'Park Patrol', iat: Date.now() };
  const body = b64url(Buffer.from(JSON.stringify(payload), 'utf8'));
  const sig = await crypto.subtle.sign(SIGN, key, Buffer.from(body, 'utf8'));
  const token = `PPL1.${body}.${b64url(sig)}`;
  fs.mkdirSync(dir, { recursive: true });
  fs.appendFileSync(ledger, `${new Date().toISOString()}\tuntil ${dateStr}\t${note}\t${token}\n`);
  console.log(`\n  Subscription key — valid until ${dateStr} (end of day, UTC)${note ? ` · ${note}` : ''}:\n`);
  console.log(`  ${token}\n`);
  console.log(`  Give this to the customer. They paste it in the guard app: Settings → Subscription → Enter key.\n`);
}

async function verify(token) {
  const { publicJwk } = JSON.parse(fs.readFileSync(keyFile, 'utf8'));
  const pub = await crypto.subtle.importKey('jwk', publicJwk, ALG, false, ['verify']);
  const [tag, body, sig] = (token || '').split('.');
  if (tag !== 'PPL1' || !body || !sig) return console.log('\n  Not a Park Patrol key.\n');
  const ok = await crypto.subtle.verify(SIGN, pub, unb64url(sig), Buffer.from(body, 'utf8'));
  if (!ok) return console.log('\n  INVALID — signature does not match (forged or corrupted).\n');
  const p = JSON.parse(unb64url(body).toString('utf8'));
  console.log(`\n  VALID · plan ${p.plan} · expires ${new Date(p.exp).toISOString().slice(0, 10)} · ${p.exp < Date.now() ? 'EXPIRED' : 'active'}\n`);
}

const [cmd, a, b] = process.argv.slice(2);
if (cmd === 'init') await init();
else if (cmd === 'issue') await issue(a, b);
else if (cmd === 'verify') await verify(a);
else console.log('\n  usage: node scripts/license-key.mjs <init | issue yyyy-mm-dd [note] | verify TOKEN>\n');
