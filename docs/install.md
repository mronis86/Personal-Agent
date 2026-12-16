# Install on a CasaOS / Docker home lab

For a non-expert on an ordinary (even slow) Ubuntu laptop running CasaOS.
Background email processing does not need to be fast. Keep memory low.

## What you will get

- A LAN web inbox Kanban board + chat (port **8080**) with a login token
- **Local Ollama** for summaries (default — no OpenAI bill)
- Gmail triage via IMAP app password (read by default)
- Optional **Suggested delete** to Gmail Trash when `ALLOW_WRITE_ACTIONS=true`
- Optional experimental Outlook web (browser only when used)
- Morning digest (default **8:00 America/New_York**)
- Fixture mode (~30 sample emails) for a first test without real mail

## Before you start

1. On the lab laptop, clone the **public** GitHub repo (no login required):

```bash
git clone https://github.com/mronis86/Personal-Agent.git
cd Personal-Agent
```

The default branch is `main` — you do **not** need to check out a feature branch.

2. Copy env defaults:

```bash
cp .env.example .env
nano .env   # or use any text editor
```

3. Set at least:

- `AUTH_TOKEN` — long random string (dashboard password)
- Leave `MAIL_MODE=fixture` for a first test (loads all ~30 sample emails automatically)
- Leave `ALLOW_WRITE_ACTIONS=false` until you want Trash moves (see [gmail-app-password.md](./gmail-app-password.md))
- Optional live defaults: `MAIL_FETCH_LIMIT=200`, `MAIL_LOOKBACK_DAYS=14`, `MAIL_SCOPE=primary`, `MAIL_PER_TAB_LIMIT=25`
- `MAIL_BATCH_SIZE=5` is LLM chunk size only (does not cap fetch)
- Live Gmail: follow [gmail-app-password.md](./gmail-app-password.md) (2SV, App Password, Enable IMAP, Test Gmail)
- Leave LLM settings on Ollama defaults unless your laptop is ~4GB RAM
  (then set `LLM_MODEL=llama3.2:1b` — see [models.md](./models.md))

4. Optional hardware printout:

```bash
./scripts/print-lab-hardware.sh
```

## A) Plain Docker Compose (simplest)

```bash
cd Personal-Agent
cp .env.example .env
# edit AUTH_TOKEN
./scripts/first-run.sh
```

Or step by step:

```bash
docker compose up -d --build
./scripts/pull-ollama-model.sh
```

Open `http://<lab-ip>:8080`, enter `AUTH_TOKEN`, and try:

> Summarize my personal Gmail. Categorize and suggest cleanup.

The first reply can take a long time on CPU while the model loads. That is expected.

### Update an existing lab checkout

```bash
cd Personal-Agent
git pull origin main
docker compose up -d --build
./scripts/pull-ollama-model.sh
```

## B) CasaOS Custom Install

1. Open CasaOS in your browser.
2. Choose **Custom Install** / **Install a customized app**.
3. Use compose file `docker-compose.casaos.yml` from this repo.
4. Provide `.env` next to the compose file (or fill CasaOS env fields). Set
   `AUTH_TOKEN`. LLM defaults already point at the bundled `ollama` service.
5. Start the app (starts **ollama** + **personal-agent**).
6. From the project folder on the lab, pull the model once:

```bash
./scripts/pull-ollama-model.sh
```

7. Open `http://<lab-ip>:8080`.

### Persistent data

- `personal-agent-data` → `/data` (digests, Outlook profile)
- `ollama-models` → Ollama model files under `/root/.ollama`

## Gmail app password (live mail)

1. Enable **2-Step Verification** on the Google account.
2. Create an **App password** (Security → App passwords).
3. In `.env`:

```env
MAIL_MODE=live
GMAIL_USER=you@gmail.com
GMAIL_APP_PASSWORD=xxxx xxxx xxxx xxxx
```

4. `docker compose up -d` again.

Reads are the default. To enable **Suggested delete → Trash** (recoverable
~30 days, never expunge), also set:

```env
ALLOW_WRITE_ACTIONS=true
```

Optional dry-run (no IMAP mutation): `WRITE_DRY_RUN=true`.

Never put the app password in the repo or logs. Details:
[gmail-app-password.md](./gmail-app-password.md).

## Outlook (experimental)

Read [outlook-policy.md](./outlook-policy.md) first. Employer policy may
forbid it. Browser starts only for Outlook runs and then exits.

## Morning digest

Default cron `0 8 * * *` with `TZ=America/New_York`. Local models may make a
digest take several minutes; overlapping runs are skipped. Failures are saved
under `/data/state/digests/`.

## Common problems

| Problem | Fix |
| --- | --- |
| Dashboard unauthorized | Wrong `AUTH_TOKEN` — check `.env` and restart |
| Chat times out / very slow | Normal on CPU; wait, or use a smaller `LLM_MODEL` |
| Model not found | Run `./scripts/pull-ollama-model.sh` |
| Ollama OOM / laptop freezes | Use `llama3.2:1b`, lower `MAIL_BATCH_SIZE` (LLM chunks), or lower `MAIL_FETCH_LIMIT` for live mail |
| Board only shows 5 fixture emails | Rebuild on latest; fixture mode always loads all samples. Clear stale board: `docker compose exec app rm -f /data/state/latest-board.json` then Triage again |
| Gmail auth error | App Password required; 2SV must be on |
| Want cloud instead | Set `LLM_BASE_URL` / `LLM_API_KEY` / `LLM_MODEL` per [models.md](./models.md) |

## Privacy

Secrets stay in `.env` / CasaOS env only. Tokens/passwords are redacted from
logs. Do not commit `.env` or `/data`.
