/**
 * Build the Android app (APK) — `npm run android:build`.
 *
 *   1. web bundle for the app: `vite build --mode native` → dist-native (cable-only, no server)
 *   2. `cap sync android`: copies it into android/app/src/main/assets/public
 *   3. Gradle: a RELEASE APK signed with the project's release key when
 *      android/keystore.properties exists (`npm run android:keystore` makes
 *      it once); otherwise a debug-signed APK, with a warning
 *   4. copies it to release/ParkPatrol.apk
 *
 * Version: versionName = package.json "version"; versionCode = minutes since
 * 2024-01-01, so every build installs over the previous one.
 *
 * Needs Java 21 and the Android SDK. Set JAVA_HOME / ANDROID_HOME, or keep the
 * defaults this project was first built with (D:\DevTools\jdk-21, D:\DevTools\android-sdk).
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
const JAVA_HOME = process.env.JAVA_HOME || 'D:\\DevTools\\jdk-21';
const ANDROID_HOME = process.env.ANDROID_HOME || process.env.ANDROID_SDK_ROOT || 'D:\\DevTools\\android-sdk';

for (const [name, dir, probe] of [
  ['JAVA_HOME', JAVA_HOME, path.join('bin', process.platform === 'win32' ? 'java.exe' : 'java')],
  ['ANDROID_HOME', ANDROID_HOME, 'platforms'],
]) {
  if (!fs.existsSync(path.join(dir, probe))) {
    console.error(`\n  ${name} not found at ${dir} — install it or set ${name}.\n`);
    process.exit(1);
  }
}

const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
const versionCode = String(Math.floor((Date.now() - Date.UTC(2024, 0, 1)) / 60_000));
const release = fs.existsSync(path.join(root, 'android', 'keystore.properties')) && process.argv[2] !== '--debug';
const env = { ...process.env, PP_VERSION_NAME: pkg.version, PP_VERSION_CODE: versionCode, JAVA_HOME, ANDROID_HOME, ANDROID_SDK_ROOT: ANDROID_HOME, PATH: `${path.join(JAVA_HOME, 'bin')}${path.delimiter}${process.env.PATH}` };
function run(cmd, args, cwd = root) {
  console.log(`\n> ${cmd} ${args.join(' ')}`);
  const r = spawnSync(cmd, args, { cwd, env, stdio: 'inherit', shell: true });
  if (r.status !== 0) process.exit(r.status ?? 1);
}

// Gradle finds the SDK through local.properties (git-ignored by android/.gitignore).
fs.writeFileSync(path.join(root, 'android', 'local.properties'), `sdk.dir=${ANDROID_HOME.replace(/\\/g, '\\\\').replace(/:/g, '\\:')}\n`);

run('node', ['scripts/fetch-map.mjs', '--if-missing']); // the built-in street map (fetched once)
run('npx', ['vite', 'build', '--mode', 'native']);
run('npx', ['cap', 'sync', 'android']);
const androidDir = path.join(root, 'android');
if (!release)
  console.warn(
    `
  WARNING: no android/keystore.properties — building a DEBUG-signed APK (fine for testing).
  For the production APK run \`npm run android:keystore\` once, back the key up, then build again.
`,
  );
run(`"${path.join(androidDir, process.platform === 'win32' ? 'gradlew.bat' : 'gradlew')}"`, [release ? 'assembleRelease' : 'assembleDebug', '--console=plain'], androidDir);

const apk = release
  ? path.join(root, 'android', 'app', 'build', 'outputs', 'apk', 'release', 'app-release.apk')
  : path.join(root, 'android', 'app', 'build', 'outputs', 'apk', 'debug', 'app-debug.apk');
// `--debug` (a test build with WebView debugging) never replaces the production APK.
const out = path.join(root, 'release', process.argv[2] === '--debug' ? 'ParkPatrol-debug.apk' : 'ParkPatrol.apk');
fs.mkdirSync(path.dirname(out), { recursive: true });
fs.copyFileSync(apk, out);
// Self-check: the plate readers must start with the files AS PACKED in the APK
// (the Android build renames/un-gzips assets; a 1.3 APK shipped with a reader that
// could not start). Fails the build. Skip only with --skip-plate-check.
if (!process.argv.includes('--skip-plate-check')) {
  console.log('\n> plate reader self-check on the APK\'s own files');
  const check = spawnSync(process.execPath, [path.join(root, 'scripts', 'test', 'plate-reader.mjs')], { cwd: root, env: { ...process.env, APK: out }, stdio: 'inherit' });
  if (check.status !== 0) {
    fs.renameSync(out, out.replace(/\.apk$/, '.BROKEN-plate-reader.apk'));
    console.error(`\n  BUILD FAILED: the plate reader does not work in this APK — it was renamed *.BROKEN-plate-reader.apk so it cannot be shipped by mistake.\n`);
    process.exit(1);
  }
}
console.log(`\nAPK ready: ${out} (${(fs.statSync(out).size / 1048576).toFixed(1)} MB) · ${release ? 'release-signed' : 'DEBUG-signed'} · version ${pkg.version} (${versionCode})\n`);
