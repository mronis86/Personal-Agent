# Roadmap

## v1 (this branch)

- Gmail via IMAP (app password); reads are default
- Optional approval-gated Trash moves (`ALLOW_WRITE_ACTIONS`, confirmation dialog, Undo, audit log)
- Experimental Outlook web scrape (on-demand browser)
- Summarize / categorize / suggest cleanup on a kanban board (incl. Suggested delete)
- Morning digest (default 8am America/New_York)
- LAN web chat + board with `AUTH_TOKEN`
- Local Ollama by default (OpenAI-compatible)
- Tool effects: `read` vs `write` + approval gate scaffolding
- Feedback training (thumbs, Keep/Delete, category corrections)

## Later (more approval-gated writes)

Each write tool must use `effect: "write"` and `needsApproval: true`:

| Tool | Purpose |
| --- | --- |
| `draft_reply` | Draft only (may stay read/local) |
| `send_message` | Send mail after explicit approval |
| `archive_message` / `label_message` | Mailbox mutations |
| `book_flight` | Travel booking after explicit approval |

See `src/agent/tools.ts` for the gate. Trash delete is the first enabled write path.
