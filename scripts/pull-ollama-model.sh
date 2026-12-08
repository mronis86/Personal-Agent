#!/usr/bin/env bash
# First-run helper: wait for the compose Ollama service, then pull LLM_MODEL.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

MODEL="${LLM_MODEL:-}"
if [[ -z "$MODEL" && -f .env ]]; then
  # shellcheck disable=SC1091
  set -a
  # Only read LLM_MODEL if present; ignore other secrets in logs.
  MODEL="$(grep -E '^LLM_MODEL=' .env | tail -n1 | cut -d= -f2- | tr -d '\r' || true)"
  set +a
fi
MODEL="${MODEL:-llama3.2:3b}"

echo "Waiting for Ollama container..."
for i in $(seq 1 60); do
  if docker compose exec -T ollama ollama list >/dev/null 2>&1; then
    break
  fi
  if [[ "$i" -eq 60 ]]; then
    echo "Ollama is not ready. Start the stack first: docker compose up -d"
    exit 1
  fi
  sleep 2
done

echo "Pulling model: $MODEL (this can take a while on a slow laptop / network)"
docker compose exec -T ollama ollama pull "$MODEL"
echo "Done. Model $MODEL is ready."
echo "Tip: first chat/digest may still be slow while the model loads into RAM."
