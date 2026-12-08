#!/usr/bin/env bash
# Build, start, and pull the default Ollama model.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

if [[ ! -f .env ]]; then
  cp .env.example .env
  echo "Created .env from .env.example — edit AUTH_TOKEN before using the dashboard."
fi

docker compose up -d --build
./scripts/pull-ollama-model.sh
echo
echo "Open http://<lab-ip>:8080 and sign in with AUTH_TOKEN from .env"
