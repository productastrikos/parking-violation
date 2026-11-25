/**
 * Verify a printed penalty notice: the QR code on the notice carries the text
 * of the notice and the issuing device's signature (src/guard/offline/noticeSign.ts).
 * Three ways in: a USB QR scanner (it types the code into the box), a photo of
 * the notice, or pasted text. The laptop checks it: /api/notices/verify.
 */
import { useRef, useState } from 'react';
import jsQR from 'jsqr';
import { AlertTriangle, CheckCircle2, Image as ImageIcon, Loader2, ShieldAlert, ShieldCheck } from 'lucide-react';
import { request } from '../lib/api';
import type { Live } from './useLive';
import { Modal, useToast } from './parts';

interface Result {
  result: 'genuine' | 'genuine-not-here' | 'forged' | 'unknown-device' | 'unsigned';
  message: string;
  ref: string;
  plate: string;
  fine: string;
  issued: string;
  device?: string;
  guard?: string | null;
  violation?: { id: string; ref: string; status: string; voided: boolean } | null;
}

/** Read a QR code from a photo, trying a few sizes (thermal paper photos are often large and soft). */
async function qrFromPhoto(file: File): Promise<string | null> {
  const bmp = await createImageBitmap(file);
  for (const target of [1000, 1600, 700, 2200]) {
    const scale = Math.min(1, target / Math.max(bmp.width, bmp.height));
    const w = Math.round(bmp.width * scale);
    const h = Math.round(bmp.height * scale);
    const c = document.createElement('canvas');
    c.width = w;
    c.height = h;
    const ctx = c.getContext('2d', { willReadFrequently: true })!;
    ctx.drawImage(bmp, 0, 0, w, h);
    const hit = jsQR(ctx.getImageData(0, 0, w, h).data, w, h, { inversionAttempts: 'attemptBoth' });
    if (hit?.data) return hit.data;
  }
  return null;
}

export function VerifyNoticeModal({ live, onClose, onOpen }: { live: Live; onClose: () => void; onOpen: (id: string) => void }) {
  const toast = useToast();
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [res, setRes] = useState<Result | null>(null);
  const file = useRef<HTMLInputElement>(null);

  async function check(t = text) {
    if (!t.trim()) return;
    setBusy(true);
    setRes(null);
    try {
      setRes(await request<Result>('/api/notices/verify', { method: 'POST', token: live.token, body: JSON.stringify({ text: t }) }));
    } catch (e) {
      toast((e as Error).message, 'error');
    } finally {
      setBusy(false);
    }
  }
  async function fromPhoto(f: File) {
    setBusy(true);
    try {
      const t = await qrFromPhoto(f);
      if (!t) {
        toast('No QR code found in the photo. Photograph the code flat and in focus, filling most of the picture.', 'error');
        return;
      }
      setText(t);
      await check(t);
    } finally {
      setBusy(false);
      if (file.current) file.current.value = '';
    }
  }

  const good = res && (res.result === 'genuine' || res.result === 'genuine-not-here');
  const bad = res && res.result === 'forged';
  return (
    <Modal title="Verify a penalty notice" onClose={onClose}>
      <p className="muted" style={{ marginTop: 0 }}>
        Scan the QR code on the notice with a USB code scanner (it types into the box), or choose a photo of the notice. The laptop checks the signature of the device that issued it — a changed amount, plate or date shows as not genuine.
      </p>
      <textarea
        className="input"
        rows={6}
        autoFocus
        value={text}
        onChange={(e) => setText(e.target.value)}
        placeholder={'PARKING PENALTY NOTICE\nNo: PV-…\n…\nVerify: PPN1.…'}
        aria-label="Code from the notice"
        style={{ width: '100%', fontFamily: 'var(--font-mono, monospace)', fontSize: 12.5 }}
      />
      <div style={{ display: 'flex', gap: 8, marginTop: 8 }}>
        <button className="btn btn-primary" disabled={busy || !text.trim()} onClick={() => void check()}>
          {busy ? <Loader2 size={15} className="spin" /> : <ShieldCheck size={15} />} Check
        </button>
        <input ref={file} type="file" accept="image/*" hidden onChange={(e) => e.target.files?.[0] && void fromPhoto(e.target.files[0])} />
        <button className="btn" disabled={busy} onClick={() => file.current?.click()}>
          <ImageIcon size={15} /> Read from a photo
        </button>
        <span style={{ flex: 1 }} />
        {text && (
          <button
            className="btn btn-ghost"
            onClick={() => {
              setText('');
              setRes(null);
            }}
          >
            Clear
          </button>
        )}
      </div>

      {res && (
        <div className={`g-verify ${good ? 'is-good' : bad ? 'is-bad' : 'is-warn'}`} role="status">
          <div className="g-verify-head">
            {good ? <CheckCircle2 size={20} /> : bad ? <ShieldAlert size={20} /> : <AlertTriangle size={20} />}
            <b>{good ? 'Genuine' : bad ? 'Not genuine' : res.result === 'unsigned' ? 'No signature' : 'Unknown device'}</b>
          </div>
          <div>{res.message}</div>
          <dl className="g-verify-dl">
            {res.ref && (
              <>
                <dt>Notice</dt>
                <dd>{res.ref}</dd>
              </>
            )}
            {res.plate && (
              <>
                <dt>Plate</dt>
                <dd>{res.plate}</dd>
              </>
            )}
            {res.fine && (
              <>
                <dt>Fine</dt>
                <dd>{res.fine}</dd>
              </>
            )}
            {res.issued && (
              <>
                <dt>Issued</dt>
                <dd>{new Date(res.issued).toLocaleString('en-GB')}</dd>
              </>
            )}
            {res.device && (
              <>
                <dt>Device</dt>
                <dd>
                  {res.device}
                  {res.guard ? ` · ${res.guard}` : ''}
                </dd>
              </>
            )}
          </dl>
          {res.violation && (
            <button className="btn btn-sm" onClick={() => onOpen(res.violation!.id)}>
              Open the ticket
            </button>
          )}
        </div>
      )}
    </Modal>
  );
}
