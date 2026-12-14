#!/usr/bin/env sh
# macOS/Linux version of fetch-model.ps1.
set -e
dest="$(cd "$(dirname "$0")/.." && pwd)/models/all-MiniLM-L6-v2"
mkdir -p "$dest"
curl -fL -o "$dest/model_quantized.onnx" https://huggingface.co/Xenova/all-MiniLM-L6-v2/resolve/main/onnx/model_quantized.onnx
curl -fL -o "$dest/vocab.txt" https://huggingface.co/Xenova/all-MiniLM-L6-v2/resolve/main/vocab.txt \
  || curl -fL -o "$dest/vocab.txt" https://huggingface.co/sentence-transformers/all-MiniLM-L6-v2/resolve/main/vocab.txt
ls -l "$dest"
