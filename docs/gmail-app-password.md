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

The agent selects the inbox as **read-only** and never sends, deletes,
archives, or labels messages in v1.
