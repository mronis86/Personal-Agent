# Gmail App Password — live IMAP checklist

## Exact setup steps

1. **Enable 2-Step Verification** on the Google Account  
   Google Account → **Security** → **2-Step Verification** → turn on.

2. **Create an App Password**  
   Google Account → **Security** → **App passwords**  
   (search “App passwords” if the link is hidden)  
   Create one for **Mail** / other. Copy the **16-character** password.

3. **Enable IMAP in Gmail**  
   Gmail → ⚙️ **See all settings** → **Forwarding and POP/IMAP** →  
   **Enable IMAP** → Save Changes.

4. **Configure `.env` on the lab**

```env
MAIL_MODE=live
GMAIL_USER=you@gmail.com
GMAIL_APP_PASSWORD=your-16-char-app-password

# Scan defaults (also adjustable in the dashboard)
MAIL_FETCH_LIMIT=200
MAIL_LOOKBACK_DAYS=14
MAIL_SCOPE=primary
MAIL_PER_TAB_LIMIT=15

# Writes stay OFF until you are ready
ALLOW_WRITE_ACTIONS=false
WRITE_DRY_RUN=true
```

5. Restart:

```bash
sudo docker compose up -d --build
```

## Safe first-run checklist

1. Open the dashboard and click **Test Gmail connection**.  
   Expect: `Gmail OK — inbox has N message(s)` and a Trash path like `[Gmail]/Trash`.  
   If you see an **auth** error: wrong App Password / 2SV not on / used normal password.  
   If you see **imap_disabled**: turn IMAP on in Gmail settings (step 3).

2. Keep `ALLOW_WRITE_ACTIONS=false` and triage **Primary** (default), last **14** days.  
   Each Gmail tab board has two columns: **Keep / Review** and **Suggested delete**.
   Toggle **Sender Search** for cleanup: multi-select Gmail tabs (**Primary**, **Social**, **Promotions**; **Updates** optional), then Triage to fetch only those (X-GM-RAW per tab) into accumulated sender groups. Brand-level masters (e.g. Google, not Google Business Profile) with nested subtypes, per-email checkboxes, expand/preview (from + snippet + why), subtype or selected delete/keep. Unsubscribe is link-first; Delete is Trash-only with confirm. Default batch Limit is 200 (raise to 500); use **Load more** to merge the next batch into the same brand/sender groups (status shows on board X · loaded Y). **Occasional senders** is the bottom group for 1–2 email senders that aren’t clear cleanup.

3. Bonus cleanup (Keep / Delete mode): switch scope to **Promotions**, **Social**, or **Updates**, or use **All tabs**  
   (limited per tab). Use the Gmail tab bar to review each bucket.

4. When ready for Trash moves (still recoverable ~30 days, never expunge):

```env
ALLOW_WRITE_ACTIONS=true
WRITE_DRY_RUN=true
```

Restart, delete one Suggested-delete card, confirm the UI says **dry-run** (no real IMAP move). Check `/data/state/audit.jsonl`.

5. Live Trash (still reversible with **Undo** for the last batch):

```env
WRITE_DRY_RUN=false
```

Restart, delete with confirmation. Undo if needed. Gmail Trash retains mail ~30 days.

## What the agent reads (live)

- `X-GM-LABELS` / category tabs (Primary, Social, Promotions, Updates, Forums)
- `List-Unsubscribe` header
- Read/unread flags and date
- Scope: INBOX (default) or Promotions-only; lookback days; fetch limit

Promotions/Social tabs lean toward Suggested delete. Protections (never auto-delete): personal people, receipts, bank, calendar, first-contact — Gmail Primary / `CATEGORY_PERSONAL` is only a weak hint, not a protect.

## Notes

- Use an **App Password**, never your normal Gmail password.
- Never commit `.env` or paste the App Password into the repo or chat logs.
- Fixture mode (`MAIL_MODE=fixture`) does not need Gmail credentials.
