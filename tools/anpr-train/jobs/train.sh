#!/bin/bash
# Fine-tune fast-plate-ocr CCT-S v2 (global) on UAE plates, then export ONNX and score it.
set -e
export PATH=/root/venv/bin:/root/.local/bin:/usr/bin:/bin HOME=/root
export KERAS_BACKEND=tensorflow TF_CPP_MIN_LOG_LEVEL=2
cd "$(dirname "$0")/.."  # this folder
EPOCHS=${EPOCHS:-24}
OUT=runs/uae-$(date +%m%d-%H%M)
mkdir -p "$OUT"
python build_csv.py
fast-plate-ocr train \
  --model-config-file base/cct_s_v2_global_model_config.yaml \
  --plate-config-file cfg/uae_plate_config.yaml \
  --annotations data/train.csv \
  --val-annotations data/val.csv \
  --weights-path base/cct_s_v2_global.keras \
  --lr ${LR:-0.0004} --warmup-fraction 0.03 \
  --batch-size 128 --epochs $EPOCHS \
  --early-stopping-patience 6 --early-stopping-metric val_plate_acc \
  --workers ${WORKERS:-6} --use-multiprocessing \
  --label-smoothing 0.05 \
  --output-dir "$OUT"
echo "TRAINED $OUT"
BEST=$(ls -t $(find "$OUT" -name '*.keras') | head -1)
fast-plate-ocr export --model "$BEST" --format onnx --plate-config-file cfg/uae_plate_config.yaml --save-dir "$OUT"
ONNX=$(find "$OUT" -name '*.onnx' | head -1)
python evaluate.py "$ONNX" slots eval
echo "DONE $ONNX"
