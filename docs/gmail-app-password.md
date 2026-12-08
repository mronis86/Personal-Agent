# Gmail App Password (short checklist)

1. Enable **2-Step Verification** on the Google account.
2. Google Account → **Security** → **App passwords**.
3. Create a password for “Mail”.
4. Set in `.env`:

```env
MAIL_MODE=live
GMAIL_USER=you@gmail.com
GMAIL_APP_PASSWORD=your-16-char-app-password
```

5. Restart the app.

## Read vs write

By default the agent **reads** INBOX and only **suggests** cleanup.

Optional Trash moves (still recoverable in Gmail for ~30 days):

```env
ALLOW_WRITE_ACTIONS=true
# Optional dry-run (no IMAP mutation; logs + UI behave as if deleted):
# WRITE_DRY_RUN=true
```

Then restart, triage the board, and use **Delete** / **Delete all N** on the
**Suggested delete** column. Every delete requires an explicit click and a
confirmation dialog. Use **Undo** for the last Trash batch.

The same App Password is used for read and write IMAP sessions. Writes open a
non-readonly session only for the Trash move, never permanent expunge.

Audit trail: `/data/state/audit.jsonl` (append-only).
