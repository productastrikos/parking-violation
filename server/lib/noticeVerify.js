/**
 * Check a printed penalty notice from its QR code.
 *
 * The device signs the QR text when the notice is issued
 * (src/guard/offline/noticeSign.ts): the last line is
 * "Verify: PPN1.<key id>.<ECDSA P-256 signature, base64url>", over
 * "PPN1\n" + the other lines. The laptop learnt each device's public key at the
 * USB handover (store.addNoticeKey). A changed amount, plate or date — or a
 * home-made notice — fails.
 */
import crypto from 'node:crypto';

export function verifyNotice(text, store) {
  const lines = String(text ?? '')
    .slice(0, 4000)
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  const vLine = lines.find((l) => /^Verify:\s*PPN1\./.test(l));
  const field = (name) => lines.find((l) => l.startsWith(`${name}:`))?.slice(name.length + 1).trim() ?? '';
  const out = { ref: field('No'), plate: field('Plate'), fine: field('Fine'), issued: field('Issued') };
  if (!lines.length) return { error: 'Scan or paste the code from the notice' };
  if (!vLine) return { ...out, result: 'unsigned', message: 'This notice has no signature (printed before signing was added, or not by Park Patrol).' };

  const [, kid, sig] = vLine.replace(/^Verify:\s*/, '').split('.');
  const key = store.noticeKey(kid);
  if (!key) return { ...out, result: 'unknown-device', message: `Signed by device ${kid}, which has never been plugged into this laptop.` };

  const msg = ['PPN1', ...lines.filter((l) => l !== vLine)].join('\n');
  let good = false;
  try {
    const pub = crypto.createPublicKey({ key: key.jwk, format: 'jwk' });
    const bytes = Buffer.from(String(sig).replace(/-/g, '+').replace(/_/g, '/'), 'base64');
    good = crypto.verify('sha256', Buffer.from(msg), { key: pub, dsaEncoding: 'ieee-p1363' }, bytes);
  } catch {
    good = false;
  }
  const dev = store.devices().find((d) => d.deviceId === key.deviceId);
  const device = dev?.label || kid;
  if (!good) return { ...out, result: 'forged', device, message: 'The signature does not match: this notice was changed after it was issued, or it is not genuine.' };

  const v = store.findViolation(out.ref);
  return {
    ...out,
    result: v ? 'genuine' : 'genuine-not-here',
    device,
    guard: v?.guardName ?? null,
    violation: v ? { id: v.id, ref: v.ref, status: v.status, voided: Boolean(v.voided) } : null,
    message: v
      ? v.voided
        ? 'Genuine notice — but the ticket was VOIDED on this laptop.'
        : 'Genuine notice, issued by a Park Patrol device. The ticket is on this laptop.'
      : 'Genuine notice, issued by a Park Patrol device. The ticket has not reached this laptop yet.',
  };
}
