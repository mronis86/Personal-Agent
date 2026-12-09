#!/usr/bin/env bash
# Print CPU, RAM, and GPU info so you can choose an Ollama model size.
set -euo pipefail

echo "=== Personal Agent · lab hardware ==="
echo "Date: $(date -Is 2>/dev/null || date)"
echo

echo "--- CPU ---"
if command -v lscpu >/dev/null 2>&1; then
  lscpu | sed -n '1,20p'
elif [[ -f /proc/cpuinfo ]]; then
  grep -m1 'model name' /proc/cpuinfo || true
  grep -c '^processor' /proc/cpuinfo | awk '{print "processors: "$1}'
else
  echo "CPU info unavailable"
fi
echo

echo "--- RAM ---"
if command -v free >/dev/null 2>&1; then
  free -h
elif [[ -f /proc/meminfo ]]; then
  awk '/MemTotal|MemAvailable/ {print}' /proc/meminfo
else
  echo "RAM info unavailable"
fi
echo

echo "--- GPU ---"
if command -v nvidia-smi >/dev/null 2>&1; then
  nvidia-smi --query-gpu=name,memory.total,driver_version --format=csv,noheader || nvidia-smi | sed -n '1,15p'
elif command -v lspci >/dev/null 2>&1; then
  lspci | grep -Ei 'vga|3d|display' || echo "No VGA/3D devices reported"
else
  echo "GPU tools unavailable (no nvidia-smi / lspci)"
fi
echo

echo "--- Recommendation (CPU-first home lab) ---"
echo "Default path: local Ollama (no OpenAI bill). Expect slow replies on CPU."
echo "  ~4GB RAM  -> llama3.2:1b   (slow, keep MAIL_BATCH_SIZE=3 for LLM chunks)"
echo "  ~8GB RAM  -> llama3.2:3b   (default; still slow on CPU)"
echo "  ~16GB RAM -> llama3.2:3b or qwen2.5:3b (steadier)"
echo "Cloud API remains optional. See docs/models.md"
