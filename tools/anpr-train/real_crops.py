"""
Crop the plate from every real photo exactly like the app does (plateNet.ts):
YOLOv9-t detector at 384 letterbox -> best box -> margin 4% x / 8% y -> 128x64.
Also crops the 8 test-plates. Writes real/crops/*.png and real/crops.csv
(file, label, emirate, group, split, box_score).

Split: plates whose label is 'unsure' or unparseable are eval-only-excluded.
Pairs of the same plate share a group (same number) and stay on one side.
"""
import csv
import hashlib
import os
import re
import sys

import cv2
import numpy as np
import onnxruntime as ort

ROOT = os.path.dirname(os.path.abspath(__file__))
DET = os.path.join(ROOT, "..", "..", "public", "anpr", "plate-detector.onnx")
OUT = os.path.join(ROOT, "real", "crops")
os.makedirs(OUT, exist_ok=True)
det = ort.InferenceSession(DET, providers=["CPUExecutionProvider"])


def detect(rgb):
    H, W = rgb.shape[:2]
    S = 384
    r = min(S / W, S / H)
    nw, nh = round(W * r), round(H * r)
    dx, dy = (S - nw) // 2, (S - nh) // 2
    canvas = np.full((S, S, 3), 114, np.uint8)
    canvas[dy:dy + nh, dx:dx + nw] = cv2.resize(rgb, (nw, nh), interpolation=cv2.INTER_LINEAR)
    x = canvas.astype(np.float32).transpose(2, 0, 1)[None] / 255.0
    out = det.run(None, {det.get_inputs()[0].name: x})[0]
    if out.shape[0] == 0:
        return None
    best = out[np.argmax(out[:, -1])]
    x1, y1, x2, y2 = best[1:5]
    return ((x1 - dx) / r, (y1 - dy) / r, (x2 - x1) / r, (y2 - y1) / r, float(best[-1]))


def crop(rgb, box):
    H, W = rgb.shape[:2]
    bx, by, bw, bh, _ = box
    mx, my = bw * 0.04, bh * 0.08
    cx, cy = max(0, bx - mx), max(0, by - my)
    cw, ch = min(W - cx, bw + 2 * mx), min(H - cy, bh + 2 * my)
    c = rgb[int(cy):int(cy + ch), int(cx):int(cx + cw)]
    return cv2.resize(c, (128, 64), interpolation=cv2.INTER_LINEAR)


def main():
    rows = []
    src = list(csv.DictReader(open(os.path.join(ROOT, "real", "labels.csv"), encoding="utf-8")))
    tp = os.environ.get("TEST_PLATES") or os.path.join(ROOT, "..", "..", "test-plates")
    for f in sorted(os.listdir(tp)):
        m = re.match(r"\d+-([a-z]+)-(\w{1,2})-(\d{1,5})", f)
        if f.endswith(".jpg") and m:
            src.append({"file": "TP:" + f, "emirate": m.group(1), "code": m.group(2), "number": m.group(3), "confidence": "sure"})
    for s in src:
        path = os.path.join(tp, s["file"][3:]) if s["file"].startswith("TP:") else os.path.join(ROOT, "real", "img", s["file"])
        bgr = cv2.imread(path)
        if bgr is None:
            continue
        rgb = cv2.cvtColor(bgr, cv2.COLOR_BGR2RGB)
        box = detect(rgb)
        code, number = s["code"].strip(), s["number"].strip()
        ok = re.fullmatch(r"\d{1,5}", number) and re.fullmatch(r"([A-Z]{1,2}|\d{1,2})?", code)
        label = (code.ljust(2, "_") + number) if ok else ""
        group = number or s["file"]
        tp_file = s["file"].startswith("TP:")
        # ~45% of groups go to training; test-plates, unsure and odd labels never train.
        h = int(hashlib.md5(group.encode()).hexdigest(), 16) % 100
        split = "eval" if (tp_file or s["confidence"] != "sure" or not ok or h >= 45) else "train"
        name = s["file"].replace("TP:", "tp_").rsplit(".", 1)[0] + ".png"
        score = box[4] if box else 0.0
        if box and box[4] >= 0.25:
            cv2.imwrite(os.path.join(OUT, name), cv2.cvtColor(crop(rgb, box), cv2.COLOR_RGB2BGR))
        else:
            name = ""
        rows.append({"file": name, "src": s["file"], "label": label, "emirate": s["emirate"], "group": group, "split": split, "conf": s["confidence"], "box_score": round(score, 3)})
    with open(os.path.join(ROOT, "real", "crops.csv"), "w", newline="", encoding="utf-8") as f:
        w = csv.DictWriter(f, fieldnames=list(rows[0]))
        w.writeheader()
        w.writerows(rows)
    n = len(rows)
    print(f"{n} photos; detected {sum(1 for r in rows if r['file'])}; train {sum(1 for r in rows if r['split']=='train' and r['file'])}; eval {sum(1 for r in rows if r['split']=='eval' and r['file'])}")


if __name__ == "__main__":
    main()
