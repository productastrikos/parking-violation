/**
 * Create the release signing key for the Android app — `npm run android:keystore`, ONCE.
 *
 *   android/keystore/parkpatrol-release.jks   the key (RSA 4096, valid 30 years)
 *   android/keystore.properties               where it is + its random passwords
 *
 * Both are git-ignored. BACK THEM UP (e.g. on two USB drives kept apart):
 * every future update of the app must be signed with this same key, or
 * Android refuses to install it over the old app — and uninstalling the old
 * app would delete the tickets still on the device.
 *
 * Refuses to run if a key already exists (it never overwrites one).
 */
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
const JAVA_HOME = process.env.JAVA_HOME || 'D:\\DevTools\\jdk-21';
const keytool = path.join(JAVA_HOME, 'bin', process.platform === 'win32' ? 'keytool.exe' : 'keytool');
const props = path.join(root, 'android', 'keystore.properties');
const dir = path.join(root, 'android', 'keystore');
const store = path.join(dir, 'parkpatrol-release.jks');

if (fs.existsSync(props) || fs.existsSync(store)) {
  console.error('\n  A release key already exists (android/keystore.properties or android/keystore/). Not touching it.\n');
  process.exit(1);
}
if (!fs.existsSync(keytool)) {
  console.error(`\n  keytool not found at ${keytool} — set JAVA_HOME to a JDK.\n`);
  process.exit(1);
}
fs.mkdirSync(dir, { recursive: true });
const pass = crypto.randomBytes(24).toString('base64url');
const dname = process.env.PP_KEY_DNAME || 'CN=Park Patrol, OU=Field Enforcement, O=Astrikos, C=AE';
const r = spawnSync(
  keytool,
  ['-genkeypair', '-v', '-keystore', store, '-storetype', 'PKCS12', '-alias', 'parkpatrol', '-keyalg', 'RSA', '-keysize', '4096', '-validity', '10950', '-storepass', pass, '-keypass', pass, '-dname', dname],
  { stdio: ['ignore', 'ignore', 'inherit'] },
);
if (r.status !== 0) process.exit(r.status ?? 1);
fs.writeFileSync(
  props,
  [
    '# Park Patrol release signing — NEVER commit, BACK UP together with keystore/parkpatrol-release.jks',
    'storeFile=keystore/parkpatrol-release.jks',
    `storePassword=${pass}`,
    'keyAlias=parkpatrol',
    `keyPassword=${pass}`,
    '',
  ].join('\n'),
);
console.log(`\n  Release key created:\n    ${store}\n    ${props}\n  BACK BOTH UP NOW. Then \`npm run android:build\` makes a release-signed APK.\n`);
