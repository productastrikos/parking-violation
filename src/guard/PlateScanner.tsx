/**
 * Live plate scanner — point the phone at a plate and it reads itself.
 *
 * The camera stream (getUserMedia, rear camera) fills the screen with a
 * plate-shaped guide box. About twice a second the box region of the current
 * frame is cut out, cleaned up and read on the phone (plateOcr.readFrame).
 * Readings are VOTED across frames: a confirmed frame read counts 1, an unsure
 * one ½, and the plate locks at 2 from at least two frames — never on a single
 * frame, however sure it looks. The phone vibrates and the frame itself becomes
 * the plate photo — evidence of what was read.
 *
 * Works offline (camera and reader are both on the phone), on Android Chrome
 * and iPhone Safari / Home Screen app (iOS 14.3+). If the camera cannot be
 * opened (permission, old browser), the guard falls back to the phone's own
 * camera app via `onFallback`, which runs the still-photo reader instead.
 *
 * THE PHOTO NEVER WAITS FOR THE READER. "Photo only" takes the plate photo and
 * returns at once; the shutter keeps the photo first and reads it after (with a
 * time limit), and "Use photo" works while it reads. If the reader cannot start
 * on this phone, the guard is told and simply takes the photo and types the plate.
 */
import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { Camera, Check, Flashlight, FlashlightOff, Image as ImageIcon, Loader2, RotateCcw, ScanLine, X } from 'lucide-react';
import { readFrame, readPlate, ensureReader, getReaderError, getReaderState, subscribeReader, withTimeout, NO_READ, type PlateRead } from './offline/plateOcr';
import { PlateChip } from '../lib/ui';

export interface ScanResult extends PlateRead {
  photo: Blob;
}

const GUIDE_RATIO = 4.2; // UAE plates are long and low
const LOCK_WEIGHT = 2;

export default function PlateScanner({ onResult, onClose, onFallback }: { onResult: (r: ScanResult) => void; onClose: () => void; onFallback: () => void }) {
  const video = useRef<HTMLVideoElement>(null);
  const box = useRef<HTMLDivElement>(null);
  const stage = useRef<HTMLDivElement>(null);
  const stream = useRef<MediaStream | null>(null);
  const [state, setState] = useState<'starting' | 'scanning' | 'locked' | 'error'>('starting');
  const [error, setError] = useState('');
  const [seen, setSeen] = useState<{ number: string; hits: number } | null>(null);
  const [locked, setLocked] = useState<ScanResult | null>(null);
  const [torch, setTorch] = useState<boolean | null>(null);
  const [shooting, setShooting] = useState(false);
  const votes = useRef(new Map<string, { hits: number; weight: number; reads: number; conf: number; codes: Map<string, number>; emirate: string | null }>());
  const busy = useRef(false);
  const reader = useSyncExternalStore(subscribeReader, getReaderState);
  const [reading, setReading] = useState(false);
  const [readNote, setReadNote] = useState('');

  // Start the reader alongside the camera (usually already warm from sign-in).
  useEffect(() => {
    void ensureReader().catch(() => {});
  }, []);

  // Start the rear camera.
  useEffect(() => {
    let alive = true;
    (async () => {
      try {
        if (!navigator.mediaDevices?.getUserMedia) throw new Error('unsupported');
        const s = await navigator.mediaDevices.getUserMedia({ video: { facingMode: { ideal: 'environment' }, width: { ideal: 1920 }, height: { ideal: 1080 } }, audio: false });
        if (!alive) return s.getTracks().forEach((t) => t.stop());
        stream.current = s;
        const v = video.current!;
        v.srcObject = s;
        await v.play().catch(() => {});
        const caps = (s.getVideoTracks()[0]?.getCapabilities?.() ?? {}) as { torch?: boolean };
        if (caps.torch) setTorch(false);
        setState('scanning');
      } catch (e) {
        const name = (e as { name?: string }).name;
        setError(name === 'NotAllowedError' ? 'Camera permission is off for this app. Allow it in the phone settings, or use the camera app instead.' : 'The live camera is not available here. Use the camera app instead.');
        setState('error');
      }
    })();
    return () => {
      alive = false;
      stream.current?.getTracks().forEach((t) => t.stop());
    };
  }, []);

  /** The guide box, in the video's own pixels (the video is shown with object-fit: cover). */
  function guideCrop(maxW = 1000): HTMLCanvasElement | null {
    const v = video.current;
    const b = box.current?.getBoundingClientRect();
    const st = stage.current?.getBoundingClientRect();
    if (!v || !b || !st || !v.videoWidth) return null;
    const scale = Math.max(st.width / v.videoWidth, st.height / v.videoHeight);
    const ox = (st.width - v.videoWidth * scale) / 2;
    const oy = (st.height - v.videoHeight * scale) / 2;
    const sx = (b.left - st.left - ox) / scale;
    const sy = (b.top - st.top - oy) / scale;
    const sw = b.width / scale;
    const sh = b.height / scale;
    const k = Math.min(1, maxW / sw);
    const c = document.createElement('canvas');
    c.width = Math.round(sw * k);
    c.height = Math.round(sh * k);
    c.getContext('2d')!.drawImage(v, sx, sy, sw, sh, 0, 0, c.width, c.height);
    return c;
  }

  function frameBlob(): Promise<Blob | null> {
    const v = video.current;
    if (!v?.videoWidth) return Promise.resolve(null);
    const k = Math.min(1, 1600 / Math.max(v.videoWidth, v.videoHeight));
    const c = document.createElement('canvas');
    c.width = Math.round(v.videoWidth * k);
    c.height = Math.round(v.videoHeight * k);
    c.getContext('2d')!.drawImage(v, 0, 0, c.width, c.height);
    return new Promise((r) => c.toBlob(r, 'image/jpeg', 0.85));
  }

  async function lock(r: PlateRead) {
    const photo = await frameBlob();
    if (!photo) return;
    navigator.vibrate?.(70);
    setLocked({ ...r, photo });
    setState('locked');
    // The guide box may have cut off the code box: one full read of the locked frame, kept only if it agrees on the number.
    if (!r.code || !r.emirate) {
      try {
        const full = await readPlate(photo);
        if (full.number === r.number && (full.code || full.emirate)) {
          setLocked((cur) => (cur && cur.number === r.number ? { ...cur, code: cur.code || full.code, emirate: cur.emirate || full.emirate } : cur));
        }
      } catch {
        /* keep the frame read */
      }
    }
  }

  // The read loop — only once the reader is running.
  useEffect(() => {
    if (state !== 'scanning' || reader !== 'ready') return;
    let alive = true;
    const tick = async () => {
      if (!alive || busy.current) return;
      busy.current = true;
      try {
        const crop = guideCrop();
        if (!crop) return;
        const r = await readFrame(crop);
        if (!alive || r.verdict === 'none' || r.number.length < 3) return;
        const v = votes.current.get(r.number) ?? { hits: 0, weight: 0, reads: 0, conf: 0, codes: new Map(), emirate: null };
        v.hits += 1;
        v.weight += r.verdict === 'read' ? 1 : 0.5;
        if (r.verdict === 'read') v.reads += 1;
        v.conf += r.confidence;
        if (r.code) v.codes.set(r.code, (v.codes.get(r.code) ?? 0) + 1);
        v.emirate ||= r.emirate;
        votes.current.set(r.number, v);
        setSeen({ number: r.number, hits: v.hits });
        const avg = v.conf / v.hits;
        if (v.hits >= 2 && v.weight >= LOCK_WEIGHT) {
          const code = [...v.codes.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? '';
          await lock({ number: r.number, code, emirate: v.emirate, raw: r.raw, confidence: Math.round(Math.min(99, avg + (v.hits - 1) * 3)), verdict: v.reads ? 'read' : 'unsure' });
        }
      } catch {
        /* a bad frame — the next one will do */
      } finally {
        busy.current = false;
      }
    };
    const id = window.setInterval(() => void tick(), 450);
    return () => {
      alive = false;
      clearInterval(id);
    };
  }, [state, reader]);

  /** Shutter: keep the photo first, then try to read it — the guard can use the photo at any time. */
  async function shutter() {
    setShooting(true);
    let photo: Blob | null = null;
    try {
      photo = await frameBlob();
    } finally {
      setShooting(false);
    }
    if (!photo) return;
    navigator.vibrate?.(40);
    setLocked({ ...NO_READ(), photo });
    setState('locked');
    setReadNote('');
    if (getReaderState() === 'failed') {
      setReadNote(`The plate reader could not start — use the photo and type the plate. (${getReaderError() || 'unknown reason'})`);
      return;
    }
    setReading(true);
    try {
      const r = await withTimeout(readPlate(photo), 20_000, 'Reading the plate');
      setLocked((cur) => (cur && cur.photo === photo ? { ...r, photo } : cur));
    } catch {
      setReadNote('Could not read the plate here — use the photo and type the plate.');
    } finally {
      setReading(false);
    }
  }

  /** Photo only: no reading at all. */
  async function photoOnly() {
    setShooting(true);
    try {
      const photo = await frameBlob();
      if (photo) onResult({ ...NO_READ(), photo });
    } finally {
      setShooting(false);
    }
  }

  async function toggleTorch() {
    const track = stream.current?.getVideoTracks()[0];
    if (!track || torch === null) return;
    try {
      await track.applyConstraints({ advanced: [{ torch: !torch } as MediaTrackConstraintSet] });
      setTorch(!torch);
    } catch {
      setTorch(null);
    }
  }

  function rescan() {
    votes.current.clear();
    setSeen(null);
    setLocked(null);
    setReadNote('');
    setReading(false);
    setState('scanning');
  }

  const hint =
    reader === 'failed'
      ? 'Plate reader not available on this phone — take the photo, then type the plate'
      : reader !== 'ready'
        ? 'Starting the plate reader… you can take the photo now'
        : seen
          ? null
          : 'Fill the box with the plate, straight on';

  return (
    <div className="ps-wrap" role="dialog" aria-label="Scan number plate">
      <div className="ps-stage" ref={stage}>
        <video ref={video} className="ps-video" playsInline muted autoPlay />
        <div className="ps-shade" />
        <div className={`ps-box${state === 'locked' ? ' is-locked' : ''}`} ref={box} style={{ aspectRatio: String(GUIDE_RATIO) }}>
          <span className="ps-corner tl" />
          <span className="ps-corner tr" />
          <span className="ps-corner bl" />
          <span className="ps-corner br" />
          {state === 'scanning' && <span className="ps-sweep" />}
        </div>
      </div>

      <header className="ps-top">
        <button className="ps-round" onClick={onClose} aria-label="Close scanner">
          <X size={22} />
        </button>
        <div className="ps-title">
          <ScanLine size={16} /> Scan number plate
        </div>
        {torch !== null ? (
          <button className="ps-round" onClick={() => void toggleTorch()} aria-label="Torch">
            {torch ? <FlashlightOff size={20} /> : <Flashlight size={20} />}
          </button>
        ) : (
          <span style={{ width: 44 }} />
        )}
      </header>

      <div className="ps-bottom">
        {state === 'starting' && (
          <div className="ps-hint">
            <Loader2 size={16} className="spin" /> Opening the camera…
          </div>
        )}
        {state === 'scanning' && (
          <>
            <div className="ps-hint">
              {hint ?? (
                <>
                  Reading <b className="mono">{seen?.number}</b> — hold steady…
                </>
              )}
            </div>
            <div className="ps-actions">
              <button className="ps-link" onClick={onFallback}>
                <Camera size={16} /> Camera app
              </button>
              <button className="ps-shutter" onClick={() => void shutter()} aria-label="Take photo and read" disabled={shooting}>
                {shooting ? <Loader2 size={26} className="spin" /> : <span />}
              </button>
              <button className="ps-link" onClick={() => void photoOnly()} disabled={shooting}>
                <ImageIcon size={16} /> Photo only
              </button>
            </div>
          </>
        )}
        {state === 'locked' && locked && (
          <div className="ps-result">
            {reading ? (
              <div className="ps-conf">
                <Loader2 size={15} className="spin" style={{ verticalAlign: '-3px' }} /> Reading the plate… or use the photo now
              </div>
            ) : readNote ? (
              <div className="ps-conf">{readNote}</div>
            ) : locked.number ? (
              <>
                <PlateChip plate={{ emirate: locked.emirate ?? 'AD', code: locked.code, number: locked.number, source: 'ocr' }} large />
                <div className="ps-conf">{locked.verdict === 'read' ? 'Check it matches the plate in front of you' : 'Not sure of this reading — compare every character with the plate, or try again'}</div>
              </>
            ) : (
              <div className="ps-conf">No plate number found in that shot. Try again, closer and straight on — or use the photo and type the plate.</div>
            )}
            <div className="ps-result-actions">
              <button className="btn btn-lg" onClick={rescan}>
                <RotateCcw size={18} /> Again
              </button>
              <button className="btn btn-primary btn-lg" onClick={() => onResult(locked)}>
                <Check size={18} /> {locked.number && !reading ? (locked.verdict === 'read' ? 'Use plate' : 'Yes, use it') : 'Use photo'}
              </button>
            </div>
          </div>
        )}
        {state === 'error' && (
          <div className="ps-result">
            <div className="ps-conf">{error}</div>
            <div className="ps-result-actions">
              <button className="btn btn-lg" onClick={onClose}>
                Cancel
              </button>
              <button className="btn btn-primary btn-lg" onClick={onFallback}>
                <Camera size={18} /> Camera app
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
