/**
 * A stand-in for Google's adb, for the automated USB-dock test
 * (scripts/test/dock-e2e.mjs). It pretends one SUNMI V3e is on the cable
 * while FAKE_ADB_DIR/connected exists, and records the dock key the Hub
 * sends (am broadcast) in FAKE_ADB_DIR/dock.json — the test then plays the app.
 */
import fs from 'node:fs';
import path from 'node:path';

const dir = process.env.FAKE_ADB_DIR;
const args = process.argv.slice(2);
const out = (s) => process.stdout.write(s);
const log = (s) => dir && fs.appendFileSync(path.join(dir, 'calls.log'), `${s}\n`);
log(args.join(' '));

if (args[0] === 'version') out('Android Debug Bridge version 1.0.41\nVersion 35.0.2-fake\n');
else if (args[0] === 'start-server') out('');
else if (args[0] === 'devices') {
  const state = dir && fs.existsSync(path.join(dir, 'connected')) ? fs.readFileSync(path.join(dir, 'connected'), 'utf8').trim() || 'device' : null;
  out(`List of devices attached\n${state ? `FAKEV3E001\t${state} product:V3E model:V3e device:V3E transport_id:3\n` : ''}\n`);
} else if (args[0] === '-s') {
  const [, , cmd, ...rest] = args;
  const line = rest.join(' ');
  if (cmd === 'reverse') out(`${rest[1] ?? ''}\n`);
  else if (cmd === 'install') out('Performing Streamed Install\nSuccess\n');
  else if (cmd === 'shell') {
    if (line.includes('getprop')) out('SUNMI\nV3e\n11\n');
    else if (line.startsWith('dumpsys package')) out(fs.existsSync(path.join(dir, 'no-app')) ? '' : 'Packages:\n  Package [xyz.astrikos.parkpatrol]\n    versionCode=1 minSdk=24\n    versionName=1.0.0\n');
    else if (line.startsWith('am broadcast')) {
      const key = rest[rest.indexOf('key') + 1];
      const port = Number(rest[rest.indexOf('port') + 1]);
      const hub = rest[rest.indexOf('hub') + 1];
      fs.writeFileSync(path.join(dir, 'dock.json'), JSON.stringify({ key, port, hub }));
      out('Broadcasting: Intent { act=xyz.astrikos.parkpatrol.DOCK }\nBroadcast completed: result=0\n');
    } else if (line.startsWith('am start')) out('Starting: Intent { cmp=xyz.astrikos.parkpatrol/.MainActivity }\n');
    else out('');
  }
} else {
  process.stderr.write(`fake adb: unsupported ${args.join(' ')}\n`);
  process.exit(1);
}
