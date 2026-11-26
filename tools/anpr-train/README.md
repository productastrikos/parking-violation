# UAE plate reader: training kit

This folder rebuilds `models/anpr/plate-reader-uae.onnx`, the plate network's reader in the guard app
(`src/guard/offline/plateNet.ts`). The model is fast-plate-ocr's CCT-S v2 "global" model (ankandrew,
MIT), fine-tuned on UAE plates. The results are in `test-plates/README.md`, under "UAE-trained reader".

## What the model outputs

* Input: a 128×64 RGB crop of the plate, made with the app's own detector and margins (4% x, 8% y).
* 10 slots over `0-9 A-Z _`:
  * slots 0–1 hold the **code**, left-aligned and padded with `_`;
  * slots 2 onward hold the **number**, then `_` padding.
  * Examples: `5_12345___`, `1348217___`, `BB3091____`.
* An emirate head with 8 classes (`cfg/uae_plate_config.yaml`). The app does not use it yet.

## Files

| File | What it does |
|---|---|
| `gen.py` | Draws synthetic plates to the real designs of every emirate (`real/DESIGNS.md`), then adds tilt, blur, noise, JPEG artefacts, low resolution and loose crops. `python gen.py data/train 45000 1` and `python gen.py data/val 4000 2`. |
| `real/labels.csv` | 107 real UAE plate photos from Wikimedia Commons, with labels, source URL and licence (mostly CC BY-SA). The images are not in the repo; download them from `source_url` into `real/img/` as `r001.jpg` and so on. |
| `real_crops.py` | Crops the real photos and the 8 photos in `test-plates/` with the app's detector. Splits them by plate number: about 45% train, the rest held out. Test plates and unsure labels are always held out. |
| `build_csv.py` | Makes `data/train.csv` (synthetic plus the real train crops ×25) and `data/val.csv`. |
| `evaluate.py` | `python evaluate.py MODEL.onnx slots eval` scores the held-out real crops. It reports numbers right, "sure (≥ 0.9) and wrong", codes and emirates. Set `VERBOSE=1` for one line per plate. |
| `jobs/train.sh` | Fine-tunes (from `base/cct_s_v2_global.keras`), exports to ONNX and scores. Runs in WSL. |
| `jobs/snap.sh` | While training runs: exports the current best checkpoint and scores it. |
| `wsl-setup.sh` | Sets up the Python environment inside WSL Ubuntu 24.04. |

## Retraining

On Windows, Smart App Control blocks the TensorFlow, PyTorch and JAX DLLs, so training runs in WSL.
WSL needs about 20 GB on a drive with space; moving the distro to D: worked. Training uses CPU only and takes about 30 minutes per epoch with 49k images.

1. `wsl -d Ubuntu-24.04 -u root -- bash wsl-setup.sh`
2. Put the base model in `base/`: `cct_s_v2_global.keras` and its model config from the fast-plate-ocr releases.
3. Download the real photos (see `real/labels.csv`), then run `python real_crops.py`. This needs numpy, Pillow, opencv and onnxruntime.
4. Generate the synthetic sets with `gen.py` (as in the table above).
5. In WSL, run `bash jobs/train.sh`, optionally with `EPOCHS=8`. Check the held-out score after each epoch with `jobs/snap.sh`.
6. Pick the best checkpoint. It must have **0 "sure & wrong"**. Copy it to `models/anpr/plate-reader-uae.onnx`, then:
   * run `npm run postinstall` (copy-ocr-assets places it in `public/anpr`);
   * build with `npx vite build --mode native`;
   * run `npm run test:plates`;
   * run the real-photo check with `PLATES_CSV=tools/anpr-train/real/eval_photos.csv node scripts/test/plate-reader.mjs`.
7. Recheck `NET_ALONE` in `src/guard/offline/plateOcr.ts` against the new model's confidences. Keep it above every wrong reading.

## The shipped model (26 Nov 2026)

* Epoch 6 of the run, at learning rate 4e-4.
* Held-out real crops: 52/69 numbers right, 0 sure-and-wrong.
* Training was stopped after epoch 6: epochs 5 and 6 scored the same on real plates. More real UAE photos are the most useful next step: the app's own confirmed captures would be ideal, but only with permission.
