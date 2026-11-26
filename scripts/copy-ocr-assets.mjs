/**
 * Self-host the plate-reader (Tesseract.js) files under public/ocr/.
 *
 * WHY. By default Tesseract.js downloads its worker, WASM core and language
 * data from a CDN on first use. A guard standing in a car park with no signal
 * would get nothing. Copied into public/, the service worker precaches them
 * with the app shell, so plate reading works on a phone that is fully offline
 * — on Android and iPhone alike.
 *
 * Runs on `npm install` (postinstall). Safe to re-run; it only copies.
 * The English language data (`eng.traineddata.gz`, ~2 MB, the "fast" model)
 * is fetched once from jsDelivr if it is not already in public/ocr/ — that is
 * a build-machine download, never a phone download.
 */
import fs from 'node:fs';
import path from 'node:path';
import https from 'node:https';

const root = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '..');
const out = path.join(root, 'public', 'ocr');
fs.mkdirSync(out, { recursive: true });

function copy(from, to) {
  const src = path.join(root, 'node_modules', from);
  if (!fs.existsSync(src)) {
    console.warn(`[ocr] missing ${from} — plate reading will fall back to manual entry`);
    return;
  }
  fs.copyFileSync(src, path.join(out, to));
}

copy('tesseract.js/dist/worker.min.js', 'worker.min.js');
// The SIMD+LSTM build covers every phone from the last ~5 years (iOS 16.4+, Chrome 91+);
// the plain LSTM build is the fallback Tesseract picks when SIMD is unavailable.
// The .wasm.js builds embed the WASM, so the separate .wasm files are not needed.
for (const f of ['tesseract-core-simd-lstm.wasm.js', 'tesseract-core-lstm.wasm.js']) {
  copy(`tesseract.js-core/${f}`, f);
}

/* ── The plate network (src/guard/offline/plateNet.ts): ONNX Runtime Web's
   WebAssembly engine under public/ort/, and two open models under public/anpr/:
     plate-detector.onnx  finds the plate in the photo (YOLOv9-t, 384 px,
                          open-image-models by ankandrew, MIT licence)
     plate-reader.onnx    reads the characters (fast-plate-ocr CCT-S v2 "global",
                          ankandrew, MIT licence)
   Downloaded once on the build machine, checked against pinned SHA-256 sums. */
const ortOut = path.join(root, 'public', 'ort');
fs.mkdirSync(ortOut, { recursive: true });
for (const f of ['ort-wasm-simd-threaded.wasm', 'ort-wasm-simd-threaded.mjs']) {
  const src = path.join(root, 'node_modules', 'onnxruntime-web', 'dist', f);
  if (fs.existsSync(src)) fs.copyFileSync(src, path.join(ortOut, f));
  else console.warn(`[anpr] missing onnxruntime-web/dist/${f} — the plate network is off; the reader still works`);
}
const anprOut = path.join(root, 'public', 'anpr');
fs.mkdirSync(anprOut, { recursive: true });
const MODELS = [
  { file: 'plate-detector.onnx', url: 'https://github.com/ankandrew/open-image-models/releases/download/assets/yolo-v9-t-384-license-plates-end2end.onnx', sha256: '888397b96d761c89db40bc9c305838e8652660f5e282c2cadebbe8d2951a77a8' },
  { file: 'plate-reader.onnx', url: 'https://github.com/ankandrew/fast-plate-ocr/releases/download/arg-plates/cct_s_v2_global.onnx', sha256: '384bbbd2cea3ef54761d3df70822ef3a349ee1a112aeafddbe0e3ba06bc6e47b' },
];
const { createHash } = await import('node:crypto');
const sha = (f) => createHash('sha256').update(fs.readFileSync(f)).digest('hex');
/* The UAE-trained reader (fine-tuned from cct_s_v2_global on UAE plates — see
   tools/anpr-train/README.md) lives in the repo and replaces the generic one. */
const uaeReader = path.join(root, 'models', 'anpr', 'plate-reader-uae.onnx');
if (fs.existsSync(uaeReader)) {
  fs.copyFileSync(uaeReader, path.join(anprOut, 'plate-reader.onnx'));
  console.log('[anpr] plate-reader.onnx = UAE-trained reader (models/anpr)');
}
for (const m of MODELS) {
  if (m.file === 'plate-reader.onnx' && fs.existsSync(uaeReader)) continue;
  const dest = path.join(anprOut, m.file);
  if (fs.existsSync(dest) && sha(dest) === m.sha256) continue;
  try {
    const res = await fetch(m.url, { redirect: 'follow' });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const buf = Buffer.from(await res.arrayBuffer());
    const got = createHash('sha256').update(buf).digest('hex');
    if (got !== m.sha256) throw new Error(`checksum mismatch (${got.slice(0, 12)}…)`);
    fs.writeFileSync(dest, buf);
    console.log(`[anpr] ${m.file} ready (${(buf.length / 1e6).toFixed(1)} MB)`);
  } catch (e) {
    console.warn(`[anpr] ${m.file} download failed (${e.message}) — the plate network is off; the reader still works`);
  }
}

const lang = path.join(out, 'eng.traineddata.gz');
if (fs.existsSync(lang) && fs.statSync(lang).size > 100_000) {
  console.log('[ocr] assets ready in public/ocr');
} else {
  const url = 'https://cdn.jsdelivr.net/npm/@tesseract.js-data/eng@1.0.0/4.0.0_best_int/eng.traineddata.gz';
  await new Promise((resolve) => {
    const get = (u, hops = 0) =>
      https
        .get(u, (res) => {
          if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location && hops < 5) return get(res.headers.location, hops + 1);
          if (res.statusCode !== 200) {
            console.warn(`[ocr] language data download failed (${res.statusCode}) — plate reading will be manual only`);
            res.resume();
            return resolve();
          }
          const file = fs.createWriteStream(lang);
          res.pipe(file);
          file.on('finish', () => file.close(() => {
            console.log('[ocr] assets ready in public/ocr');
            resolve();
          }));
        })
        .on('error', (e) => {
          console.warn(`[ocr] language data download failed (${e.message}) — plate reading will be manual only`);
          resolve();
        });
    get(url);
  });
}
