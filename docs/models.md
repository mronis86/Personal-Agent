# Models (local Ollama default)

This app does **background** email triage. Speed does not matter. Memory does.
**Default path: local Ollama** (no OpenAI bill). A cloud OpenAI-compatible API
is an optional switch.

## Default (compose)

```env
LLM_BASE_URL=http://ollama:11434/v1
LLM_API_KEY=ollama
LLM_MODEL=llama3.2:3b
LLM_TIMEOUT_MS=180000
LLM_RETRIES=2
```

After `docker compose up -d --build`, pull the model once:

```bash
./scripts/pull-ollama-model.sh
# or: docker compose exec ollama ollama pull llama3.2:3b
```

## Recommended small models by RAM (CPU-only laptop)

| Laptop RAM | Suggested `LLM_MODEL` | What to expect |
| --- | --- | --- |
| ~4GB | `llama3.2:1b` or `qwen2.5:0.5b` | Very slow; keep `MAIL_BATCH_SIZE=3` (LLM chunks); first answer can take minutes |
| ~8GB | `llama3.2:3b` (default) | Slow on CPU; fine for morning digests |
| ~16GB | `llama3.2:3b` or `qwen2.5:3b` | Still CPU-slow, more headroom with CasaOS |
| 16GB+ with GPU | same small tags, or try `qwen2.5:7b` carefully | Faster load; watch VRAM |

Avoid 7B+ models on a low-RAM CasaOS laptop unless you know you have spare memory.

Check hardware:

```bash
./scripts/print-lab-hardware.sh
```

## Tips for reliable small-CPU summarization

1. **Small LLM batches** — keep `MAIL_BATCH_SIZE=3`–`5` (messages per model call). This does **not** limit how many emails are fetched.
2. **Live fetch size** — use `MAIL_FETCH_LIMIT` (default 200, max 500) as the triage / Sender Search batch size. Use **Load more** to merge the next batch into the same brand/sender groups (~6000 unread; UI shows on board X · loaded Y). Fixture mode always loads the full sample set. Clear delete/order/shipping/receipt cards skip LLM card summaries.
3. **Truncate long emails** — the app caps prompt size (`LLM_MAX_INPUT_CHARS`).
4. **Short structured prompts** — triage asks for `HEADLINE` / `CATEGORIES` / `CLEANUP` only.
5. **Long timeouts + retries** — defaults are 180s and 2 retries.
6. **Digest overlap guard** — a slow digest will not start a second run until finished; failures are written under `/data/state/digests/`.
7. **Warm-up** — the first request after boot can be the slowest while the model loads.

## Optional cloud switch

Only if you later want a paid API:

```env
LLM_BASE_URL=https://api.openai.com/v1
LLM_API_KEY=sk-...
LLM_MODEL=gpt-4o-mini
```

You can stop the `ollama` service if you fully switch to cloud.
