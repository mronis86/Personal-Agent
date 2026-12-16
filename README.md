# personal-email-agent

Self-hosted personal email assistant for an Ubuntu home lab (CasaOS / Docker).
Built for an ordinary slow laptop: **local Ollama by default** (no OpenAI bill),
small batches, browser only on demand.

## Features (v1)

- Summarize, categorize, suggest cleanup on a kanban board (Keep/Delete + By sender groups)
- Gmail via **IMAP app password** (read by default)
- Optional **Suggested delete → Gmail Trash** behind `ALLOW_WRITE_ACTIONS` (off by default; confirmation + Undo; never expunge)
- Experimental Outlook web scrape (Playwright; policy warning)
- Morning digest (default 8am `America/New_York`)
- LAN web inbox Kanban board + chat (`AUTH_TOKEN`); learns from category / Keep / Delete feedback
- Bundled **Ollama** service + persistent model volume
- Fixture mode with ~30 sample messages covering every column

Writes stay off until you set `ALLOW_WRITE_ACTIONS=true`. See [docs/gmail-app-password.md](docs/gmail-app-password.md).

## Quick start

```bash
git clone https://github.com/mronis86/Personal-Agent.git
cd Personal-Agent
cp .env.example .env
# set AUTH_TOKEN
./scripts/first-run.sh
```

Open `http://<lab-ip>:8080`.

**Full install:** [docs/install.md](docs/install.md)

## Models

- **Default:** local Ollama (`llama3.2:3b`) — [docs/models.md](docs/models.md)
- Cloud OpenAI-compatible API is optional
- Hardware helper: `./scripts/print-lab-hardware.sh`

## Docs

- [docs/install.md](docs/install.md) — CasaOS and Docker Compose
- [docs/gmail-app-password.md](docs/gmail-app-password.md)
- [docs/outlook-policy.md](docs/outlook-policy.md) — employer policy warning
- [docs/roadmap.md](docs/roadmap.md) — approval-gated writes later
- [docs/models.md](docs/models.md)

## Develop without Docker

```bash
cp .env.example .env
# AUTH_TOKEN=dev-token-at-least-8-chars
# MAIL_MODE=fixture
# For local Ollama on the host: LLM_BASE_URL=http://127.0.0.1:11434/v1
npm install
npm test
npm run lint
AUTH_TOKEN=dev-token-at-least-8-chars MAIL_MODE=fixture LLM_API_KEY= npm run dev
```
