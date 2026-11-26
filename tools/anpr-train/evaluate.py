"""
Score a plate-reader ONNX on the held-out real crops, the way the app uses it.

  python evaluate.py MODEL.onnx [legacy|slots] [split]

legacy: the app's current parsing (pads dropped, parseUae).  slots: the UAE
fine-tuned format (slots 0-1 code, 2.. number).
Reports: number right; "sure & wrong" (numberConf >= 0.9, what the app trusts);
coverage at that threshold; code right when the number is right.
"""
import csv
import os
import re
import sys

import cv2
import numpy as np
import onnxruntime as ort

ROOT = os.path.dirname(os.path.abspath(__file__))
ALPHA = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ_"


def parse_legacy(text, conf):
    chars = list(text)
    norm = ["0" if c == "O" and ((i > 0 and chars[i - 1].isdigit()) or (i + 1 < len(chars) and chars[i + 1].isdigit())) else c for i, c in enumerate(chars)]
    s = "".join(norm)
    m = re.search(r"(\d{1,5})$", s)
    if not m:
        return "", "", 0.0
    num = m.group(1)
    st = m.start()
    prefix = re.sub(r"I$", "", s[:st])
    code = prefix if re.fullmatch(r"[A-Z]{1,2}|\d{1,2}", prefix) else ""
    return code, num, float(min(conf[st:st + len(num)]))


def parse_slots(slots, probs):
    code = "".join(c for c in slots[:2] if c != "_")
    numpart = slots[2:]
    num = "".join(c for c in numpart if c != "_")
    # Number must be contiguous digits from slot 2; trailing pads only.
    if not re.fullmatch(r"\d{1,5}_*", "".join(numpart)):
        return code, "", 0.0
    nconf = float(min(probs[2:2 + len(num)])) if num else 0.0
    # A pad predicted right after the number must also be confident (else the length is unsure).
    if len(num) < 8:
        nconf = min(nconf, float(probs[2 + len(num)]))
    if code and not re.fullmatch(r"[A-Z]{1,2}|\d{1,2}", code):
        code = ""
    return code, num, nconf


def run(model, mode, split):
    sess = ort.InferenceSession(model, providers=["CPUExecutionProvider"])
    out_names = [o.name for o in sess.get_outputs()]
    rows = [r for r in csv.DictReader(open(os.path.join(ROOT, "real", "crops.csv"), encoding="utf-8")) if r["split"] == split and r["label"]]
    stats = dict(n=0, det=0, right=0, sure=0, sure_wrong=0, code_right=0, code_n=0, em_n=0, em_sure=0, em_sure_right=0)
    REG = ["AbuDhabi", "Dubai", "Sharjah", "Ajman", "RAK", "Fujairah", "UAQ", "Unknown"]
    lines = []
    for r in rows:
        stats["n"] += 1
        want_code, want_num = r["label"][:2].replace("_", ""), r["label"][2:]
        if not r["file"]:
            lines.append(f"  -- {r['src']:<16} no plate box      want {want_code} {want_num}")
            continue
        stats["det"] += 1
        img = cv2.cvtColor(cv2.imread(os.path.join(ROOT, "real", "crops", r["file"])), cv2.COLOR_BGR2RGB)
        res = sess.run(None, {sess.get_inputs()[0].name: img[None].astype(np.uint8)})
        plate = res[out_names.index("plate")] if "plate" in out_names else res[0]
        p = plate.reshape(10, len(ALPHA))
        idx = p.argmax(1)
        probs = p.max(1)
        slots = "".join(ALPHA[i] for i in idx)
        if mode == "legacy":
            text = "".join(c for c in slots if c != "_")
            conf = [float(probs[i]) for i, c in enumerate(slots) if c != "_"]
            code, num, nconf = parse_legacy(text, conf)
        else:
            code, num, nconf = parse_slots(slots, probs)
        if "region" in out_names and r["emirate"] in REG[:7]:
            rp = res[out_names.index("region")].reshape(-1)
            stats["em_n"] += 1
            if rp.max() >= 0.9:
                stats["em_sure"] += 1
                stats["em_sure_right"] += REG[int(rp.argmax())] == r["emirate"]
        ok = num == want_num
        sure = nconf >= 0.9
        stats["right"] += ok
        stats["sure"] += sure
        stats["sure_wrong"] += sure and not ok
        if ok and want_code:
            stats["code_n"] += 1
            stats["code_right"] += code == want_code
        tag = "ok " if ok else ("BAD" if sure else "-- ")
        lines.append(f"  {tag} {r['src']:<16} {slots}  -> {code or '·':>2} {num or '—':<6} {nconf:.2f}   want {want_code or '·':>2} {want_num}")
    return stats, lines


if __name__ == "__main__":
    model = sys.argv[1]
    mode = sys.argv[2] if len(sys.argv) > 2 else "slots"
    split = sys.argv[3] if len(sys.argv) > 3 else "eval"
    s, lines = run(model, mode, split)
    if os.environ.get("VERBOSE"):
        print("\n".join(lines))
    n = s["n"]
    print(f"{os.path.basename(model)} [{mode}] on {split}: {n} plates, detector found {s['det']}")
    print(f"  number right     {s['right']}/{n} ({100*s['right']/n:.0f}%)")
    print(f"  sure (>=0.90)    {s['sure']}/{n}  -> sure & WRONG: {s['sure_wrong']}")
    print(f"  code right       {s['code_right']}/{s['code_n']} (when number right)")
    if s["em_n"]:
        print(f"  emirate sure>=.9 {s['em_sure']}/{s['em_n']}, of which right {s['em_sure_right']}")
