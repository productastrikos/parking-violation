/**
 * The plate network — a second, independent plate reader that runs ON THE
 * DEVICE with no network (ONNX Runtime Web, WebAssembly, one thread).
 *
 *   1. plate-detector.onnx  finds the plate in the photo (YOLOv9-tiny, 384×384,
 *                           open-image-models, MIT). Works on whole-car photos
 *                           and small, far plates.
 *   2. plate-reader.onnx    reads the plate's characters from the crop
 *                           (fast-plate-ocr CCT-S v2 "global", MIT): 10 slots
 *                           of 0-9 A-Z, each with its own confidence.
 *
 * The app ships a UAE-trained reader (models/anpr/plate-reader-uae.onnx,
 * fine-tuned from the global one — tools/anpr-train/README.md). Its 10 slots
 * are laid out as CODE (slots 0-1) + NUMBER (slots 2..), and it also guesses
 * the emirate (8 classes). It is recognised by its 8-class region output;
 * with the generic reader the old parser runs instead.
 * plateOcr.ts decides how far each reading is trusted: agreement with
 * Tesseract is filled in; the UAE reader alone fills in only when it is very
 * sure; it can veto a Tesseract number it disagrees with (→ suggestion); every
 * other case is a suggestion the guard confirms. Files: public/anpr,
 * public/ort (placed by scripts/copy-ocr-assets.mjs). If anything is missing,
 * this returns null and the app reads plates with Tesseract alone.
 */
/* The few parts of ONNX Runtime Web used here. */
interface Tensor {
  dims: readonly number[];
  data: Float32Array | Uint8Array;
}
interface InferenceSession {
  inputNames: readonly string[];
  outputNames: readonly string[];
  run(feeds: Record<string, unknown>): Promise<Record<string, Tensor>>;
}
interface Ort {
  env: { wasm: { wasmPaths: string; numThreads: number }; logLevel: string };
  InferenceSession: { create(url: string, options: unknown): Promise<InferenceSession> };
  Tensor: new (type: 'float32' | 'uint8', data: Float32Array | Uint8Array, dims: number[]) => unknown;
}

const DET = '/anpr/plate-detector.onnx';
const REC = '/anpr/plate-reader.onnx';
const DET_SIZE = 384;
const REC_W = 128;
const REC_H = 64;
const ALPHABET = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ_';
const SLOTS = 10;

let ortP: Promise<Ort> | null = null;
let sessions: Promise<{ ort: Ort; det: InferenceSession; rec: InferenceSession } | null> | null = null;

function load() {
  sessions ??= (async () => {
    try {
      ortP ??= import('onnxruntime-web/wasm') as Promise<Ort>;
      const ort = await ortP;
      ort.env.wasm.wasmPaths = '/ort/';
      ort.env.wasm.numThreads = 1; // no SharedArrayBuffer in the app's WebView; one thread is fine for two small models
      ort.env.logLevel = 'error';
      const opts = { executionProviders: ['wasm'], graphOptimizationLevel: 'all' as const };
      const [det, rec] = await Promise.all([ort.InferenceSession.create(DET, opts), ort.InferenceSession.create(REC, opts)]);
      return { ort, det, rec };
    } catch (e) {
      netError = (e as Error).message;
      console.warn('[plate-net] not available:', netError);
      return null;
    }
  })();
  return sessions;
}
let netError = '';

/** 'ready', or why the network could not start (for the APK self-check in scripts/test/plate-reader.mjs). */
export async function plateNetStatus() {
  return (await load()) ? 'ready' : `failed: ${netError}`;
}

/** Load the models in the background (after sign-in), so the first plate is quick. */
export function warmUpPlateNet() {
  void load();
}

export interface NetRead {
  /** Characters as read (no padding). */
  text: string;
  /** Confidence of each character, 0–1. */
  conf: number[];
  /** Detector score for the plate box, 0–1. */
  boxScore: number;
  /** The plate box in the source image's pixels. */
  box: { x: number; y: number; w: number; h: number };
  /** Parsed as a UAE plate. */
  code: string;
  number: string;
  codeConf: number;
  numberConf: number;
  /** Emirate from the UAE reader's emirate head (null for the generic reader). */
  emirate: string | null;
  emirateConf: number;
  /** True when the UAE-trained reader produced this (its confidences can be trusted more). */
  uae: boolean;
  ms: number;
}

/* The UAE-trained reader's emirate head, in training order (anpr-train cfg/uae_plate_config.yaml). */
const UAE_REGIONS = ['AbuDhabi', 'Dubai', 'Sharjah', 'Ajman', 'RAK', 'Fujairah', 'UAQ', 'Unknown'] as const;
/** The reader's emirate → the app's emirate id (shared/catalog.js EMIRATES). */
const EMIRATE_IDS: Record<string, string> = { AbuDhabi: 'AD', Dubai: 'DXB', Sharjah: 'SHJ', Ajman: 'AJM', RAK: 'RAK', Fujairah: 'FUJ', UAQ: 'UAQ' };
export const emirateId = (k: string | null) => (k && EMIRATE_IDS[k]) || null;

/**
 * The UAE-trained reader writes fixed slots: 0–1 the code (left-justified,
 * '_' = empty), 2… the number, then '_' padding. So "5_12345___" is code 5,
 * number 12345: no guessing where the code ends. The number's confidence is
 * its weakest digit AND the pad right after it (a dropped last digit shows up
 * there), so a short read cannot look sure.
 */
export function parseUaeSlots(slots: string[], conf: number[]) {
  const codeChars = slots.slice(0, 2).filter((c) => c !== '_').join('');
  const rest = slots.slice(2).join('');
  const m = /^(\d{1,5})_*$/.exec(rest);
  if (!m) return { code: '', number: '', codeConf: 0, numberConf: 0 };
  const number = m[1];
  let numberConf = Math.min(...conf.slice(2, 2 + number.length));
  if (2 + number.length < slots.length) numberConf = Math.min(numberConf, conf[2 + number.length]);
  const code = /^([A-Z]{1,2}|\d{1,2})$/.test(codeChars) ? codeChars : '';
  const codeConf = code ? Math.min(...conf.slice(0, 2)) : 0;
  return { code, number, codeConf, numberConf };
}

function canvasOf(w: number, h: number) {
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  return c;
}

/**
 * UAE plate from the network's characters. The plates print a code (1–2
 * letters, or 1–2 digits) and a number (1–5 digits); the reader often turns
 * the divider or the Arabic between them into an "I", and a 0 into an "O".
 */
export function parseUae(text: string, conf: number[]) {
  const chars = text.split('');
  // O between/next to digits is a zero.
  const norm = chars.map((c, i) => (c === 'O' && (/\d/.test(chars[i - 1] ?? '') || /\d/.test(chars[i + 1] ?? '')) ? '0' : c));
  const s = norm.join('');
  const m = /(\d{1,5})$/.exec(s);
  if (!m) return { code: '', number: '', codeConf: 0, numberConf: 0 };
  // At most five digits are the number; digits before them ("1348217") are a code box read as one run.
  const number = m[1];
  const numStart = m.index;
  const prefix = s.slice(0, numStart).replace(/I$/, ''); // "13I48217": the divider
  const code = /^([A-Z]{1,2}|\d{1,2})$/.test(prefix) ? prefix : '';
  const numberConf = Math.min(...conf.slice(numStart, numStart + number.length));
  const codeConf = code ? Math.min(...conf.slice(0, code.length)) : 0;
  return { code, number, codeConf, numberConf };
}

/** Find and read the plate in a photo. Null when the models are not available or no plate is found. */
export async function readPlateNet(img: CanvasImageSource & { width: number; height: number }, srcW?: number, srcH?: number): Promise<NetRead | null> {
  const s = await load();
  if (!s) return null;
  const t0 = performance.now();
  const W = srcW ?? img.width;
  const H = srcH ?? img.height;
  // 1. Detector: letterbox to 384×384, RGB 0–1, CHW.
  const r = Math.min(DET_SIZE / W, DET_SIZE / H);
  const nw = Math.round(W * r);
  const nh = Math.round(H * r);
  const dx = Math.floor((DET_SIZE - nw) / 2);
  const dy = Math.floor((DET_SIZE - nh) / 2);
  const c = canvasOf(DET_SIZE, DET_SIZE);
  const ctx = c.getContext('2d', { willReadFrequently: true })!;
  ctx.fillStyle = 'rgb(114,114,114)';
  ctx.fillRect(0, 0, DET_SIZE, DET_SIZE);
  ctx.drawImage(img, dx, dy, nw, nh);
  const px = ctx.getImageData(0, 0, DET_SIZE, DET_SIZE).data;
  const plane = DET_SIZE * DET_SIZE;
  const chw = new Float32Array(3 * plane);
  for (let i = 0; i < plane; i++) {
    chw[i] = px[i * 4] / 255;
    chw[plane + i] = px[i * 4 + 1] / 255;
    chw[2 * plane + i] = px[i * 4 + 2] / 255;
  }
  const detOut = await s.det.run({ [s.det.inputNames[0]]: new s.ort.Tensor('float32', chw, [1, 3, DET_SIZE, DET_SIZE]) });
  const d = detOut[s.det.outputNames[0]] as Tensor;
  const rows = d.dims[0] ?? 0;
  const cols = d.dims[1] ?? 7;
  const dd = d.data as Float32Array;
  let best = -1;
  for (let i = 0; i < rows; i++) if (best < 0 || dd[i * cols + cols - 1] > dd[best * cols + cols - 1]) best = i;
  if (best < 0) return null;
  // [batch, x1, y1, x2, y2, class, score]
  const [x1, y1, x2, y2] = [1, 2, 3, 4].map((k) => dd[best * cols + k]);
  const boxScore = dd[best * cols + cols - 1];
  if (boxScore < 0.25) return null;
  const bx = (x1 - dx) / r;
  const by = (y1 - dy) / r;
  const bw = (x2 - x1) / r;
  const bh = (y2 - y1) / r;

  // 2. Reader: the box with a little margin, 128×64 RGB bytes, HWC.
  const mx = bw * 0.04;
  const my = bh * 0.08;
  const cx = Math.max(0, bx - mx);
  const cy = Math.max(0, by - my);
  const cw = Math.min(W - cx, bw + 2 * mx);
  const chh = Math.min(H - cy, bh + 2 * my);
  const rc = canvasOf(REC_W, REC_H);
  const rctx = rc.getContext('2d', { willReadFrequently: true })!;
  rctx.drawImage(img, cx, cy, cw, chh, 0, 0, REC_W, REC_H);
  const rp = rctx.getImageData(0, 0, REC_W, REC_H).data;
  const hwc = new Uint8Array(REC_W * REC_H * 3);
  for (let i = 0, j = 0; i < rp.length; i += 4, j += 3) {
    hwc[j] = rp[i];
    hwc[j + 1] = rp[i + 1];
    hwc[j + 2] = rp[i + 2];
  }
  const recOut = await s.rec.run({ [s.rec.inputNames[0]]: new s.ort.Tensor('uint8', hwc, [1, REC_H, REC_W, 3]) });
  const plate = (recOut.plate ?? recOut[s.rec.outputNames[0]]) as Tensor;
  const pd = plate.data as Float32Array;
  const n = ALPHABET.length;
  const slots: string[] = [];
  const slotConf: number[] = [];
  for (let slot = 0; slot < SLOTS; slot++) {
    let bi = 0;
    for (let k = 1; k < n; k++) if (pd[slot * n + k] > pd[slot * n + bi]) bi = k;
    slots.push(ALPHABET[bi]);
    slotConf.push(pd[slot * n + bi]);
  }
  const box = { x: bx, y: by, w: bw, h: bh };
  const ms = Math.round(performance.now() - t0);
  const region = recOut.region as Tensor | undefined;
  if (region && region.dims[region.dims.length - 1] === UAE_REGIONS.length) {
    // The UAE-trained reader: fixed slots, emirate head.
    const rd = region.data as Float32Array;
    let ri = 0;
    for (let k = 1; k < UAE_REGIONS.length; k++) if (rd[k] > rd[ri]) ri = k;
    return { text: slots.join(''), conf: slotConf, boxScore, box, ...parseUaeSlots(slots, slotConf), emirate: UAE_REGIONS[ri], emirateConf: rd[ri], uae: true, ms };
  }
  let text = '';
  const conf: number[] = [];
  slots.forEach((ch, i) => {
    if (ch === '_') return;
    text += ch;
    conf.push(slotConf[i]);
  });
  return { text, conf, boxScore, box, ...parseUae(text, conf), emirate: null, emirateConf: 0, uae: false, ms };
}

/* For tests: run the network alone from the console of a running app. */
(globalThis as { __ppReadPlateNet?: (b: Blob) => Promise<NetRead | null> }).__ppReadPlateNet = async (b: Blob) => {
  const bmp = await createImageBitmap(b);
  return readPlateNet(bmp as unknown as HTMLCanvasElement, bmp.width, bmp.height);
};
