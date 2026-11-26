"""Training/validation CSVs: synthetic plates + real 'train' crops (oversampled). Real 'eval' crops never enter."""
import csv
import os

ROOT = os.path.dirname(os.path.abspath(__file__))
REGIONS = {"AbuDhabi", "Dubai", "Sharjah", "Ajman", "RAK", "Fujairah", "UAQ"}
REAL_REPEAT = 25


def synth(split):
    rows = list(csv.DictReader(open(os.path.join(ROOT, "data", split, "labels.csv"), encoding="utf-8")))
    return [{"image_path": f"{split}/{r['image_path']}", "plate_text": r["plate_text"], "plate_region": r["plate_region"]} for r in rows]


real = [r for r in csv.DictReader(open(os.path.join(ROOT, "real", "crops.csv"), encoding="utf-8")) if r["split"] == "train" and r["file"] and r["label"]]
real_rows = [{"image_path": f"../real/crops/{r['file']}", "plate_text": r["label"], "plate_region": r["emirate"] if r["emirate"] in REGIONS else "Unknown"} for r in real]
train = synth("train") + real_rows * REAL_REPEAT
val = synth("val")
for name, rows in (("train.csv", train), ("val.csv", val)):
    with open(os.path.join(ROOT, "data", name), "w", newline="", encoding="utf-8") as f:
        w = csv.DictWriter(f, fieldnames=["image_path", "plate_text", "plate_region"])
        w.writeheader()
        w.writerows(rows)
print(f"train {len(train)} (real {len(real)} x{REAL_REPEAT}), val {len(val)}")
