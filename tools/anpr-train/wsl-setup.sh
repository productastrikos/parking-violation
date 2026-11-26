#!/bin/bash
set -e
export HOME=/root
export PATH=/root/.local/bin:/usr/local/bin:/usr/bin:/bin
cd /root
command -v uv >/dev/null || (curl -LsSf https://astral.sh/uv/install.sh | sh >/dev/null)
uv venv -q --allow-existing --python 3.12 /root/venv
uv pip install -q --python /root/venv/bin/python "fast-plate-ocr[train]" tensorflow onnx onnxruntime tf2onnx opencv-python-headless pillow
/root/venv/bin/python -c "import tensorflow as tf, keras; print('tf', tf.__version__, 'keras', keras.__version__)" 2>&1 | tail -1
