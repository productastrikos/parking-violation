/**
 * Read the number plate — ON THE PHONE, OFFLINE.
 *
 * Tesseract.js (OCR in WebAssembly) runs inside the app. Its worker, engine and
 * English model are self-hosted under /ocr/ and precached by the service
 * worker, so this works with no signal, on Android and iPhone.
 *
 * PIPELINE (plateCore.ts has the image logic and the reasons):
 *   1. find rows of same-height glyphs on a light panel — plate-number rows;
 *   2. read each row's glyphs alone, redrawn clean (single line, A–Z 0–9 only);
 *      a second, grey read of the same row when the first is not certain;
 *   3. accept only "[code] + 1–5 digits" with as many characters as glyphs and
 *      high per-character confidence;
 *   4. for the winning row, one sparse read around it (number hidden) for the
 *      code beside it and the emirate name.
 *
 * THE RESULT HAS A VERDICT, so the app never fills in a guess:
 *   read    every check passed — the form fills in; the guard confirms.
 *   unsure  a plate-like number was found but a check failed — the app shows it
 *           as a suggestion the guard taps to use, or types over.
 *   none    nothing plate-like — the guard types the plate.
 * There is NO whole-photo fallback any more: reading all the text in a car
 * photo is exactly what produced confident nonsense from badges and signs.
 */
import type { Worker } from 'tesseract.js';
import { emirateIn, findRows, parseRow, renderGreyCrop, renderGreyRow, renderRowMask, type Grey, type Row } from './plateCore';
import { greyOf, greyToCanvas, loadBitmap } from './plateVision';
import { emirateId, plateNetStatus, readPlateNet, type NetRead } from './plateNet';

export type Verdict = 'read' | 'unsure' | 'none';

export interface PlateRead {
  code: string;
  number: string;
  emirate: string | null;
  raw: string;
  confidence: number; // 0–100
  verdict: Verdict;
  passes?: number;
}

/*
 * STARTING THE READER — so it works offline on every phone.
 *
 * Tesseract runs in a web worker, and by default the WORKER fetches its own
 * script, engine and English model. Whether those worker requests reach the
 * offline copies is up to the platform: the service worker (web app) or the
 * app's local files (Android app) reliably serve the PAGE, not always a worker.
 * When a worker request fails offline, the reader never starts.
 *
 * So the PAGE fetches all three, the same URLs the offline cache and the app
 * carry, and hands them over: the script and engine as blob: URLs, the model
 * by placing it in the worker's own IndexedDB cache (key './eng.traineddata',
 * store keyval-store/keyval — where tesseract.js looks before it fetches; it
 * un-gzips what it finds). The worker then needs no network at all.
 * If that path fails for an unforeseen reason, the original URL path is tried.
 */
const SIMD_TEST = new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0, 1, 5, 1, 96, 0, 1, 123, 3, 2, 1, 0, 10, 10, 1, 8, 0, 65, 0, 253, 15, 253, 98, 11]);
const LANG_KEY = './eng.traineddata';
// Generous: a busy low-end handheld took ~45 s on first start in the emulator; the photo never waits for it.
const START_TIMEOUT = 90_000;
const RETRY_AFTER = 20_000;

export type ReaderState = 'idle' | 'starting' | 'ready' | 'failed';
let readerState: ReaderState = 'idle';
let readerError = '';
const stateListeners = new Set<() => void>();
function setReader(s: ReaderState, err = '') {
  readerState = s;
  readerError = err;
  stateListeners.forEach((l) => l());
}
export const getReaderState = () => readerState;
export const getReaderError = () => readerError;
export function subscribeReader(l: () => void) {
  stateListeners.add(l);
  return () => void stateListeners.delete(l);
}

export function withTimeout<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`${what} took too long`)), ms);
    p.then(
      (v) => (clearTimeout(t), resolve(v)),
      (e) => (clearTimeout(t), reject(e)),
    );
  });
}

async function fetchOk(url: string) {
  const r = await fetch(url);
  if (!r.ok) throw new Error(`${url} → ${r.status}`);
  return r;
}

/*
 * The English model ships as public/ocr/eng.traineddata.gz. The Android build
 * (aapt) UN-GZIPS every *.gz asset and drops the extension, so inside the APK the
 * same file is ocr/eng.traineddata. Both names are tried, and a response only
 * counts as the model if it is model-sized: a static server or the app's own
 * server may answer a missing file with index.html (status 200). A cached copy
 * that is not a model (an earlier failed start can leave one) is replaced.
 * scripts/test/plate-reader.mjs APK=… runs the reader on the APK's own files.
 */
const MODEL_URLS = ['/ocr/eng.traineddata.gz', '/ocr/eng.traineddata'];
const isModel = (b: unknown): boolean => b instanceof Uint8Array && b.length > 1_000_000;

async function fetchModel(): Promise<Uint8Array> {
  const tried: string[] = [];
  for (const url of MODEL_URLS) {
    try {
      const r = await fetch(url);
      const b: Uint8Array | null = r.ok ? new Uint8Array(await r.arrayBuffer()) : null;
      if (b && isModel(b)) return b;
      tried.push(`${url} → ${b ? `${b.length} bytes` : r.status}`);
    } catch (e) {
      tried.push(`${url} → ${(e as Error).message}`);
    }
  }
  throw new Error(`Plate-reader language file missing (${tried.join('; ')})`);
}

/** Put the English model where the worker looks first: its IndexedDB cache. */
async function seedModelCache() {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const q = indexedDB.open('keyval-store');
    q.onupgradeneeded = () => q.result.createObjectStore('keyval');
    q.onsuccess = () => resolve(q.result);
    q.onerror = () => reject(q.error);
  });
  try {
    if (!db.objectStoreNames.contains('keyval')) return; // not the layout tesseract.js uses — let it fetch
    const have = await new Promise<unknown>((resolve, reject) => {
      const g = db.transaction('keyval').objectStore('keyval').get(LANG_KEY);
      g.onsuccess = () => resolve(g.result);
      g.onerror = () => reject(g.error);
    });
    if (isModel(have)) return;
    const model = await fetchModel();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction('keyval', 'readwrite');
      tx.objectStore('keyval').put(model, LANG_KEY);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  } finally {
    db.close();
  }
}

async function createReader(via: 'page' | 'worker'): Promise<Worker> {
  const { createWorker, OEM } = await import('tesseract.js');
  if (via === 'worker')
    return createWorker('eng', OEM.LSTM_ONLY, { workerPath: '/ocr/worker.min.js', corePath: '/ocr/', langPath: '/ocr', gzip: true, workerBlobURL: false });
  const core = WebAssembly.validate(SIMD_TEST) ? 'tesseract-core-simd-lstm.wasm.js' : 'tesseract-core-lstm.wasm.js';
  const [script, engine] = await Promise.all([fetchOk('/ocr/worker.min.js').then((r) => r.blob()), fetchOk(`/ocr/${core}`).then((r) => r.blob())]);
  await seedModelCache();
  const scriptUrl = URL.createObjectURL(new Blob([script], { type: 'text/javascript' }));
  const engineUrl = URL.createObjectURL(new Blob([engine], { type: 'text/javascript' }));
  return createWorker('eng', OEM.LSTM_ONLY, {
    workerPath: scriptUrl,
    workerBlobURL: false,
    corePath: `${engineUrl}#${core}`, // ends in "js", so tesseract imports it as is (the fragment is ignored)
    langPath: `${window.location.origin}/ocr`, // only used if the cached model is missing
    gzip: true,
  });
}

let workerP: Promise<Worker> | null = null;
let failedAt = 0;

async function getWorker() {
  if (!workerP && failedAt && Date.now() - failedAt < RETRY_AFTER) throw new Error(readerError || 'Plate reader not available');
  if (!workerP) {
    setReader('starting');
    workerP = (async () => {
      try {
        return await withTimeout(createReader('page'), START_TIMEOUT, 'Starting the plate reader');
      } catch (e) {
        console.warn('[plate] reader start (page path) failed:', (e as Error).message);
        return await withTimeout(createReader('worker'), START_TIMEOUT, 'Starting the plate reader');
      }
    })();
  }
  try {
    const w = await workerP;
    if (readerState !== 'ready') setReader('ready');
    failedAt = 0;
    return w;
  } catch (e) {
    workerP = null; // try again later (e.g. files not cached yet)
    failedAt = Date.now();
    setReader('failed', (e as Error).message);
    throw e;
  }
}

/** Start the reader in the background (after sign-in) so the first read is quick. */
export function warmUpOcr() {
  void getWorker().catch(() => {});
}

/** Resolves when the reader is ready; rejects if it cannot start on this phone. */
export const ensureReader = () => getWorker().then(() => undefined);

const ALNUM = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
const NONE = (passes = 0): PlateRead => ({ code: '', number: '', emirate: null, raw: '', confidence: 0, verdict: 'none', passes });
/** "Nothing read" — also what a photo taken without reading carries. */
export const NO_READ = (): PlateRead => NONE();

interface Sym {
  text: string;
  confidence: number;
}
interface OcrOut {
  text: string;
  confidence: number;
  symbols: Sym[];
  words: { text: string; confidence: number; bbox: { x0: number; y0: number; x1: number; y1: number } }[];
}

// Tesseract's worker is a single queue: calls must not interleave parameter changes.
let chain: Promise<unknown> = Promise.resolve();
function ocr(worker: Worker, img: Grey, psm: string): Promise<OcrOut> {
  const run = async () => {
    await worker.setParameters({ tessedit_pageseg_mode: psm as never, tessedit_char_whitelist: ALNUM, user_defined_dpi: '300' } as never);
    const { data } = await worker.recognize(greyToCanvas(img));
    if (import.meta.env.DEV) console.debug(`[plate] psm ${psm}`, JSON.stringify(data.text), Math.round(data.confidence));
    return data as unknown as OcrOut;
  };
  const p = chain.then(run, run);
  chain = p.catch(() => {});
  return p;
}

/* ── judging one row ──────────────────────────────────────────────────── */
interface RowRead {
  code: string;
  number: string;
  conf: number;
  verdict: Verdict;
  raw: string;
}

function judge(out: OcrOut, row: Row): RowRead {
  const raw = (out.text || '').trim();
  const p = parseRow(raw);
  const syms = (out.symbols ?? []).filter((s) => /^[A-Z0-9]$/i.test(s.text));
  const confs = syms.map((s) => s.confidence);
  // Per-character confidence. (Tesseract's whole-line figure is 0 for many perfect single-line reads
  // with a whitelist, so it is not used.)
  const mean = confs.length ? confs.reduce((a, b) => a + b, 0) / confs.length : 0;
  const min = confs.length ? Math.min(...confs) : 0;
  if (!p.ok || !p.number) return { code: '', number: '', conf: 0, verdict: 'none', raw };
  let { code, number } = p;
  // A code letter read in the same row must be clear on its own (a small K read as X otherwise).
  if (code && confs.slice(0, code.length).some((c) => c < 80)) code = '';
  let verdict: Verdict = 'unsure';
  // A long digit run is a code box merged into the number ("13 48217" → "1348217").
  if (number.length > 5) {
    if (code || number.length > 7) return { code: '', number: '', conf: 0, verdict: 'none', raw };
    code = number.slice(0, number.length - 5);
    number = number.slice(-5);
    return { code, number, conf: Math.min(mean, 50), verdict: 'unsure', raw };
  }
  const read = code.length + number.length;
  const lenOk = read === row.chars;
  if (number.length >= 3 && lenOk && p.fixed === 0 && mean >= 72 && min >= 45) verdict = 'read';
  const conf = Math.round(Math.max(0, Math.min(99, mean - (lenOk ? 0 : 15) - p.fixed * 12 - (number.length < 3 ? 25 : 0))));
  // Too weak to even suggest: showing it would only plant a wrong number in the guard's head.
  if (verdict !== 'read' && (number.length < 3 || conf < 35)) return { code: '', number: '', conf: 0, verdict: 'none', raw };
  return { code, number, conf, verdict, raw };
}

async function readRow(worker: Worker, full: Grey, row: Row, n: { passes: number }): Promise<RowRead> {
  // Two independent views of the same row: its glyphs redrawn clean, and the original grey pixels.
  // A number is only trusted when BOTH say it — a single confident read of an icon or a badge
  // ("274" from a decal at 91 %) was the main source of invented plates.
  // Render settings chosen by a sweep over 26 real plate rows: glyphs ~32 px with a tight vertical
  // margin read best (25/26 for the mask); larger renders flip 5 → 9 and 1 → 7 surprisingly often.
  const views = [
    () => renderRowMask(row, { target: 32, mx: 0.8, my: 0.3 }),
    () => renderGreyRow(full, row, { target: 32, mx: 0.4, my: 0.3 }),
    () => renderRowMask(row, { target: 40, mx: 0.4, my: 0.3 }),
  ];
  const reads: RowRead[] = [];
  for (let i = 0; i < views.length; i++) {
    reads.push(judge(await ocr(worker, views[i](), '7'), row));
    n.passes++;
    if (i === 0 && !reads[0].number && row.score < 0.5) return reads[0]; // weak row, nothing in it
    // Two views agree → done.
    if (i === 1 && reads[0].number && reads[0].number === reads[1].number) break;
  }
  const tally = new Map<string, RowRead[]>();
  for (const r of reads) if (r.number) tally.set(r.number, [...(tally.get(r.number) ?? []), r]);
  const top = [...tally.values()].sort((x, y) => y.length - x.length || Math.max(...y.map((r) => r.conf)) - Math.max(...x.map((r) => r.conf)))[0];
  if (!top) return reads[0];
  const best = top.slice().sort((x, y) => y.conf - x.conf)[0];
  const code = top.map((r) => r.code).find(Boolean) ?? '';
  if (top.length >= 2) {
    const conf = Math.min(99, best.conf + 4);
    const verdict: Verdict = best.number.length >= 3 && (top.some((r) => r.verdict === 'read') || conf >= 70) ? 'read' : 'unsure';
    return { code, number: best.number, conf, verdict, raw: best.raw };
  }
  // No two views agree: doubt. Offer the best as a suggestion, never fill it in.
  return { ...best, code, verdict: 'unsure', conf: Math.min(best.conf, 60) };
}

/** Look beside the number (number hidden) for its code and the emirate name. */
async function readSurroundings(worker: Worker, full: Grey, row: Row, n: { passes: number }) {
  const f = row.full;
  const ch = f.ch;
  const box = { x: f.x - ch * 5, y: f.y - ch * 1.6, w: f.w + ch * 5.6, h: f.h + ch * 3.2 };
  const blank = { x: f.x - ch * 0.15, y: f.y - ch * 0.15, w: f.w + ch * 0.3, h: f.h + ch * 0.3 };
  const out = await ocr(worker, renderGreyCrop(full, box, ch, blank), '11');
  n.passes++;
  const emirate = emirateIn(out.text || '');
  // Crop coordinates: glyph height ≈ 52 px; the number's left edge sits at (f.x - box.x) * k.
  const k = 52 / ch;
  const numLeft = (f.x - Math.max(0, box.x)) * k;
  const numTop = (f.y - Math.max(0, box.y)) * k;
  let code = '';
  let bestD = Infinity;
  for (const w of out.words ?? []) {
    const t = (w.text || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
    if (!/^([A-Z]{1,2}|\d{1,2})$/.test(t) || t === 'AD') continue;
    const hgt = w.bbox.y1 - w.bbox.y0;
    if (w.confidence < 72 || hgt < 52 * 0.33 || hgt > 52 * 1.2) continue;
    const leftOf = w.bbox.x1 <= numLeft + 6;
    const above = w.bbox.y1 <= numTop + 6;
    if (!leftOf && !above) continue;
    const d = Math.hypot(numLeft - w.bbox.x1, (w.bbox.y0 + w.bbox.y1) / 2 - (numTop + 26));
    if (d < bestD) {
      bestD = d;
      code = t;
    }
  }
  return { code, emirate };
}

/** The core: find plate rows in grey pixels, read them, judge. */
async function readGrey(full: Grey, opts: { maxRows: number; maxPasses: number; surroundings: boolean }): Promise<PlateRead> {
  const worker = await getWorker();
  const rows = findRows(full, opts.maxRows);
  const n = { passes: 0 };
  let best: { r: RowRead; row: Row } | null = null;
  for (const row of rows) {
    if (n.passes >= opts.maxPasses) break;
    const r = await readRow(worker, full, row, n);
    if (!r.number) continue;
    if (!best || (r.verdict === 'read' && best.r.verdict !== 'read') || (r.verdict === best.r.verdict && r.conf > best.r.conf)) best = { r, row };
    if (r.verdict === 'read') break;
  }
  if (!best) return NONE(n.passes);
  let { code } = best.r;
  let emirate: string | null = null;
  if (opts.surroundings) {
    try {
      const s = await readSurroundings(worker, full, best.row, n);
      code ||= s.code;
      emirate = s.emirate;
    } catch {
      /* the number stands on its own */
    }
  }
  // Emirate markers printed beside the number are not codes (Ajman plates print "AJ").
  const MARK: Record<string, string> = { AJ: 'AJM', AD: 'AD', SHJ: 'SHJ', RAK: 'RAK', UAQ: 'UAQ', FUJ: 'FUJ' };
  if (MARK[code]) {
    emirate ||= MARK[code];
    code = '';
  }
  return { code, number: best.r.number, emirate, raw: best.r.raw, confidence: best.r.conf, verdict: best.r.verdict, passes: n.passes };
}

/**
 * Read a still photo (the plate close-up, or a photo of the whole car) with
 * BOTH readers — the Tesseract reader above and the plate network
 * (plateNet.ts) — and combine them. The rule is "fill in only what is
 * certain": a number both readers give is filled in; when they disagree, or
 * only the network sees one, it is offered as a suggestion for the guard.
 */
export async function readPlate(photo: Blob): Promise<PlateRead> {
  const img = await loadBitmap(photo);
  const g = greyOf(img, img.naturalWidth, img.naturalHeight, 1600);
  const [t, n] = await Promise.all([
    readGrey(g, { maxRows: 6, maxPasses: 9, surroundings: true }).catch((e: Error) => e),
    withTimeout(readPlateNet(img, img.naturalWidth, img.naturalHeight), 15_000, 'Plate network').catch(() => null),
  ]);
  // One reader failing (e.g. Tesseract still starting on a slow device) leaves the other's suggestion.
  if (t instanceof Error) {
    if (!n?.number) throw t;
    return combineReads(NONE(), n);
  }
  return combineReads(t, n);
}

/*
 * Trust levels for the UAE-trained reader (measured on held-out real UAE plates
 * in anpr-train/evaluate.py — see test-plates/README.md "UAE-trained reader").
 * NET_ALONE: the reader by itself may fill the number in, with no second opinion.
 * NET_CODE:  its code is used (it reads UAE codes well; the generic one did not).
 * NET_EMIRATE: its emirate guess is used when the plate text named none. OFF (above 1):
 *   on real plates its sure guesses were wrong too often (synthetic designs only go so far).
 */
// Epoch-6 model: every wrong real read scored <= 0.89, most right ones 0.94-0.96.
const NET_ALONE = 0.94;
const NET_CODE = 0.9;
const NET_EMIRATE = 1.01;

/** Tesseract's reading + the network's → one verdict. Exported for tests. */
export function combineReads(t: PlateRead, n: NetRead | null): PlateRead {
  const net = n && n.number && n.number.length >= 1 ? n : null;
  // The UAE reader saw the plate but does not back Tesseract's number: Tesseract alone may not fill it in.
  // (On real UAE photos every wrong fill-in came from Tesseract reading alone.)
  const vetoed = !!n?.uae && n.boxScore >= 0.4 && t.verdict === 'read' && t.number !== n.number;
  if (!net) return vetoed ? { ...t, verdict: 'unsure', confidence: Math.min(t.confidence, 55) } : t;
  const netSure = net.numberConf >= 0.9 && net.boxScore >= 0.4;
  const netAlone = net.uae && net.numberConf >= NET_ALONE && net.boxScore >= 0.4;
  // The generic reader's code only when near-certain; the UAE reader's at its own (measured) level.
  const netCode = net.code && net.codeConf >= (net.uae ? NET_CODE : 0.97) ? net.code : '';
  const netEmirate = net.uae && net.emirateConf >= NET_EMIRATE ? emirateId(net.emirate) : null;
  const emirate = t.emirate || netEmirate;
  const raw = `${t.raw ? `${t.raw} | ` : ''}net ${net.text}`;
  if (t.number && t.number === net.number) {
    // Two independent readers agree on the number: fill it in.
    const code = (net.uae && netCode) || t.code || netCode;
    return { ...t, code, emirate, verdict: 'read', confidence: Math.max(t.confidence, Math.round(net.numberConf * 100)), raw };
  }
  if (netAlone) {
    // The UAE reader is near-certain: it fills the number in, even where Tesseract saw nothing or misread.
    return { code: netCode, number: net.number, emirate, raw, confidence: Math.round(net.numberConf * 100), verdict: 'read', passes: t.passes };
  }
  if (t.number && netSure) {
    // They disagree: never fill in. Suggest the UAE reader's number (it is the better reader), else Tesseract's.
    if (net.uae) return { code: netCode || t.code, number: net.number, emirate, raw, confidence: 55, verdict: 'unsure', passes: t.passes };
    return { ...t, verdict: 'unsure', confidence: Math.min(t.confidence, 55), raw };
  }
  if (!t.number && (netSure || (net.uae && net.numberConf >= 0.5 && net.boxScore >= 0.4))) {
    // Only the network found a number (a far or tilted plate): a suggestion the guard confirms.
    return { code: netCode, number: net.number, emirate, raw, confidence: Math.round(net.numberConf * 60), verdict: 'unsure', passes: t.passes };
  }
  return vetoed ? { ...t, verdict: 'unsure', confidence: Math.min(t.confidence, 55), raw } : t;
}

/**
 * Read one live-camera frame, already cropped to the on-screen guide box.
 * Cheap on purpose — the scanner votes across frames.
 */
export async function readFrame(crop: HTMLCanvasElement): Promise<PlateRead> {
  const g = greyOf(crop, crop.width, crop.height, 1000);
  return readGrey(g, { maxRows: 2, maxPasses: 3, surroundings: false });
}

/* For scripts/test/plate-reader.mjs: read a photo from the console of a running app. */
(globalThis as { __ppReadPlate?: typeof readPlate }).__ppReadPlate = readPlate;
/* …and check that BOTH readers start (the test fails the build if either cannot). */
(globalThis as { __ppReaderStatus?: () => Promise<{ tesseract: string; net: string }> }).__ppReaderStatus = async () => {
  const tesseract = await ensureReader().then(
    () => 'ready',
    (e) => `failed: ${(e as Error).message}`,
  );
  return { tesseract, net: await plateNetStatus() };
};
