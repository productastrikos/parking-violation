#!/bin/bash
# Export the current best checkpoint to ONNX and score it on the held-out real plates.
set -e
export PATH=/root/venv/bin:/usr/bin:/bin HOME=/root KERAS_BACKEND=tensorflow TF_CPP_MIN_LOG_LEVEL=3 CUDA_VISIBLE_DEVICES=
cd "$(dirname "$0")/.."  # this folder
RUN=$(ls -td runs/uae-*/*/ | head -1)
EP=$(($(wc -l < "$RUN/training_log.csv") - 1))
mkdir -p snaps
cp "$RUN/best.keras" "snaps/ep$EP.keras"
nice -n 10 fast-plate-ocr export --model "snaps/ep$EP.keras" --format onnx --plate-config-file cfg/uae_plate_config.yaml --save-dir snaps > "snaps/ep$EP.export.log" 2>&1 || { tail -5 "snaps/ep$EP.export.log"; exit 1; }
VERBOSE=${VERBOSE:-} python evaluate.py "snaps/ep$EP.onnx" slots eval
