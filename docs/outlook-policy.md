# Work Outlook (web) — experimental + policy warning

## Status

**Experimental.** Outlook support drives a Chromium browser against Outlook on
the web, with a persistent profile on the data volume. The browser starts
**only when an Outlook run is requested** and is closed afterward to keep
memory low on a slow laptop.

## Employer policy

Employer policy may forbid or limit:

- Automating work email
- Persisting browser sessions / cookies for a work account
- Third-party access to corporate mail

**Confirm policy before enabling Outlook.** Prefer keeping `OUTLOOK_ENABLED=false`
(the default) unless you are sure it is allowed.

## One-time sign-in (MFA)

1. Set `OUTLOOK_ENABLED=true` and temporarily `ENABLE_OUTLOOK_VNC=true`.
2. Restart the container.
3. Open noVNC on port **6080** (for example `http://<lab-ip>:6080`).
4. From the dashboard API or docs flow, start Outlook login so a headed
   browser appears on the virtual display.
5. Complete Microsoft sign-in and MFA in that window.
6. Set `ENABLE_OUTLOOK_VNC=false` again and restart so VNC is not idle.

The profile stays under `/data/browser-profile`. Never commit that directory.

## Read-only

v1 only scrapes the inbox list and open messages. It must not send, delete,
archive, or label mail.
