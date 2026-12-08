# Roadmap

## v1 (this branch)

- Read-only Gmail via IMAP (app password, readonly mailbox)
- Experimental Outlook web scrape (on-demand browser)
- Summarize / categorize / suggest cleanup
- Morning digest (default 8am America/New_York)
- LAN web chat with `AUTH_TOKEN`
- OpenAI-compatible LLM (cloud default)
- Tool effects: `read` vs `write` + approval gate scaffolding

## Later (approval-gated writes)

Each write tool must use `effect: "write"` and `needsApproval: true`:

| Tool | Purpose |
| --- | --- |
| `draft_reply` | Draft only (may stay read/local) |
| `send_message` | Send mail after explicit approval |
| `archive_message` / `label_message` / `delete_message` | Mailbox mutations |
| `book_flight` | Travel booking after explicit approval |

See `src/agent/tools.ts` for the gate. v1 never registers write tools in the UI.
