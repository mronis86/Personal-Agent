import { ImapFlow } from "imapflow";
import type { AppConfig } from "../config.js";
import { log } from "../logger.js";
import {
  gmailTabFromLabels,
  parseListUnsubscribeHeader,
} from "./gmail-labels.js";
import type {
  GmailConnectionTestResult,
  ListInboxInput,
  MailScope,
  MailboxProvider,
  MessageDetail,
  MessageSummary,
  TrashMoveResult,
} from "./types.js";

function sleep(ms: number) {
  return new Promise((r) => setTimeout(r, ms));
}

function stripHtml(html: string): string {
  return html
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function parseUid(messageId: string): number | null {
  const m = /^gmail-uid-(\d+)$/.exec(messageId);
  return m ? Number(m[1]) : null;
}

function lookbackSince(days: number): Date {
  const d = new Date();
  d.setUTCHours(0, 0, 0, 0);
  d.setUTCDate(d.getUTCDate() - Math.max(1, days));
  return d;
}

function classifyImapError(err: unknown): {
  error: string;
  errorCode: NonNullable<GmailConnectionTestResult["errorCode"]>;
} {
  const raw = err instanceof Error ? err.message : String(err);
  const text = raw.toLowerCase();
  if (
    text.includes("invalid credentials") ||
    text.includes("authentication failed") ||
    text.includes("auth") && text.includes("fail") ||
    text.includes("application-specific password") ||
    text.includes("username and password not accepted")
  ) {
    return {
      errorCode: "auth",
      error:
        "Gmail rejected the login. Check GMAIL_USER and that GMAIL_APP_PASSWORD is a 16-character App Password (not your normal password). Enable 2-Step Verification first.",
    };
  }
  if (
    text.includes("web login required") ||
    text.includes("imap is disabled") ||
    text.includes("imap access is disabled") ||
    text.includes("please log in via your web browser")
  ) {
    return {
      errorCode: "imap_disabled",
      error:
        "Gmail IMAP appears disabled or blocked. In Gmail → Settings → See all settings → Forwarding and POP/IMAP → Enable IMAP, then retry.",
    };
  }
  if (
    text.includes("enotfound") ||
    text.includes("econnrefused") ||
    text.includes("etimedout") ||
    text.includes("network") ||
    text.includes("certificate")
  ) {
    return {
      errorCode: "network",
      error: `Could not reach Gmail IMAP (${raw}). Check network / GMAIL_HOST.`,
    };
  }
  return { errorCode: "unknown", error: raw };
}

function labelsFromMsg(msg: {
  labels?: Set<string> | string[] | null;
  flags?: Set<string> | null;
}): string[] {
  const out: string[] = [];
  const rawLabels = msg.labels
    ? Array.isArray(msg.labels)
      ? msg.labels
      : [...msg.labels]
    : [];
  for (const l of rawLabels) {
    const s = String(l).trim();
    if (s && !out.includes(s)) out.push(s);
  }
  if (!out.some((l) => l.toUpperCase() === "INBOX")) out.unshift("INBOX");
  const unread = !(msg.flags?.has("\\Seen") ?? false);
  if (unread && !out.some((l) => l.toUpperCase() === "UNREAD")) {
    out.push("UNREAD");
  }
  return out;
}

function headerMap(msg: {
  headers?: Map<string, string | string[] | Buffer> | Buffer | null;
}): Map<string, string> {
  const map = new Map<string, string>();
  if (!msg.headers) return map;
  if (Buffer.isBuffer(msg.headers)) {
    const text = msg.headers.toString("utf8");
    for (const line of text.split(/\r?\n/)) {
      const m = /^([^:]+):\s*(.*)$/.exec(line);
      if (m) map.set(m[1].toLowerCase(), m[2]);
    }
    return map;
  }
  if (msg.headers instanceof Map) {
    for (const [k, v] of msg.headers.entries()) {
      const val = Array.isArray(v)
        ? v.join(" ")
        : Buffer.isBuffer(v)
          ? v.toString("utf8")
          : String(v);
      map.set(String(k).toLowerCase(), val);
    }
  }
  return map;
}

/**
 * Gmail IMAP provider.
 * Reads open INBOX read-only (with optional Promotions filter + lookback).
 * Trash moves use a separate writable session and only move to Trash (never expunge).
 */
export function createGmailImapProvider(config: AppConfig): MailboxProvider {
  function createClient() {
    if (!config.GMAIL_USER || !config.GMAIL_APP_PASSWORD) {
      throw new Error(
        "Gmail IMAP is not configured. Set GMAIL_USER and GMAIL_APP_PASSWORD.",
      );
    }
    return new ImapFlow({
      host: config.GMAIL_HOST,
      port: config.GMAIL_PORT,
      secure: true,
      auth: {
        user: config.GMAIL_USER,
        pass: config.GMAIL_APP_PASSWORD,
      },
      logger: false,
    });
  }

  async function resolveTrashPath(client: ImapFlow): Promise<string> {
    const boxes = await client.list();
    const special = boxes.find((b) => b.specialUse === "\\Trash");
    if (special?.path) return special.path;
    const named = boxes.find(
      (b) => /\[gmail\]\/trash/i.test(b.path) || /^trash$/i.test(b.path),
    );
    if (named?.path) return named.path;
    return "[Gmail]/Trash";
  }

  async function withInboxReadOnly<T>(
    fn: (client: ImapFlow) => Promise<T>,
  ): Promise<T> {
    const client = createClient();
    await client.connect();
    try {
      const lock = await client.getMailboxLock("INBOX", { readOnly: true });
      try {
        return await fn(client);
      } finally {
        lock.release();
      }
    } finally {
      try {
        await client.logout();
      } catch {
        client.close();
      }
    }
  }

  async function moveUid(opts: {
    fromMailbox: string;
    toMailbox: string;
    uid: number;
  }): Promise<void> {
    const client = createClient();
    await client.connect();
    try {
      const lock = await client.getMailboxLock(opts.fromMailbox, {
        readOnly: false,
      });
      try {
        const result = await client.messageMove(String(opts.uid), opts.toMailbox, {
          uid: true,
        });
        if (!result) {
          throw new Error(
            `IMAP move failed for uid ${opts.uid} (${opts.fromMailbox} → ${opts.toMailbox})`,
          );
        }
      } finally {
        lock.release();
      }
    } finally {
      try {
        await client.logout();
      } catch {
        client.close();
      }
    }
  }

  function resolveScope(input: ListInboxInput): MailScope {
    return input.scope ?? config.MAIL_SCOPE ?? "inbox";
  }

  function resolveLookbackDays(input: ListInboxInput): number {
    return Math.max(
      1,
      input.lookbackDays ?? config.MAIL_LOOKBACK_DAYS ?? 14,
    );
  }

  async function searchUids(
    client: ImapFlow,
    input: ListInboxInput,
  ): Promise<number[]> {
    const lookbackDays = resolveLookbackDays(input);
    const scope = resolveScope(input);
    const since = lookbackSince(lookbackDays);
    const limit = Math.min(
      Math.max(input.limit ?? config.MAIL_FETCH_LIMIT, 1),
      100,
    );

    let uids: number[] = [];
    try {
      // Prefer Gmail's extended search when available (category tabs + newer_than).
      const parts = [`newer_than:${lookbackDays}d`, "in:inbox"];
      if (scope === "promotions") parts.push("category:promotions");
      if (input.query?.trim()) {
        parts.push(`(${input.query.trim()})`);
      }
      const found = await client.search(
        { gmraw: parts.join(" ") },
        { uid: true },
      );
      uids = (found || []).map(Number);
    } catch {
      // Fallback: standard IMAP SINCE on INBOX (no category filter).
      const found = await client.search({ since }, { uid: true });
      uids = (found || []).map(Number);
      if (scope === "promotions") {
        log.warn(
          "Gmail X-GM-RAW unavailable; promotions scope will filter client-side after fetch",
        );
      }
    }

    uids.sort((a, b) => a - b);
    return uids.slice(-limit);
  }

  function toSummary(
    msg: {
      uid?: number;
      envelope?: {
        from?: { name?: string | null; address?: string | null }[];
        subject?: string | null;
        date?: Date | null;
      } | null;
      flags?: Set<string> | null;
      labels?: Set<string> | string[] | null;
      headers?: Map<string, string | string[] | Buffer> | Buffer | null;
    },
    input: ListInboxInput,
  ): MessageSummary | null {
    const env = msg.envelope;
    const from =
      env?.from
        ?.map((a) =>
          a.name ? `${a.name} <${a.address ?? ""}>` : (a.address ?? ""),
        )
        .join(", ") || "(unknown)";
    const subject = env?.subject ?? "(no subject)";
    const receivedAt = (env?.date ?? new Date()).toISOString();
    const unread = !(msg.flags?.has("\\Seen") ?? false);
    const labels = labelsFromMsg(msg);
    const headers = headerMap(msg);
    const hasListUnsubscribe = parseListUnsubscribeHeader(
      headers.get("list-unsubscribe"),
    );
    const gmailTab = gmailTabFromLabels(labels);
    const scope = resolveScope(input);

    if (scope === "promotions" && gmailTab !== "Promotions") {
      // Client-side filter when gmraw category filter was unavailable.
      if (!labels.some((l) => /promotion/i.test(l))) return null;
    }

    if (input.query) {
      const q = input.query.toLowerCase();
      if (
        !subject.toLowerCase().includes(q) &&
        !from.toLowerCase().includes(q) &&
        !labels.some((l) => l.toLowerCase().includes(q))
      ) {
        return null;
      }
    }

    return {
      id: `gmail-uid-${msg.uid}`,
      mailbox: "gmail",
      from,
      subject,
      receivedAt,
      snippet: subject.slice(0, 140),
      labels,
      unread,
      gmailTab,
      hasListUnsubscribe,
    };
  }

  return {
    id: "gmail",
    label: "Personal Gmail (IMAP)",
    phase: "v1",

    async testConnection(): Promise<GmailConnectionTestResult> {
      if (!config.GMAIL_USER || !config.GMAIL_APP_PASSWORD) {
        return {
          ok: false,
          errorCode: "not_configured",
          error:
            "Set GMAIL_USER and GMAIL_APP_PASSWORD in .env (use a Gmail App Password).",
          host: config.GMAIL_HOST,
        };
      }
      const client = createClient();
      try {
        await client.connect();
        let trashPath = "[Gmail]/Trash";
        try {
          trashPath = await resolveTrashPath(client);
        } catch {
          // keep default
        }
        const lock = await client.getMailboxLock("INBOX", { readOnly: true });
        try {
          const box = client.mailbox;
          const inboxCount =
            box && typeof box === "object" ? Number(box.exists ?? 0) : 0;
          return {
            ok: true,
            inboxCount,
            trashPath,
            host: config.GMAIL_HOST,
            user: config.GMAIL_USER,
          };
        } finally {
          lock.release();
        }
      } catch (err) {
        const classified = classifyImapError(err);
        return {
          ok: false,
          host: config.GMAIL_HOST,
          user: config.GMAIL_USER,
          ...classified,
        };
      } finally {
        try {
          await client.logout();
        } catch {
          client.close();
        }
      }
    },

    async listMessages(input: ListInboxInput): Promise<MessageSummary[]> {
      const limit = Math.min(
        Math.max(input.limit ?? config.MAIL_FETCH_LIMIT, 1),
        100,
      );
      return withInboxReadOnly(async (client) => {
        const uids = await searchUids(client, input);
        if (!uids.length) return [];

        const out: MessageSummary[] = [];
        for await (const msg of client.fetch(
          uids.join(","),
          {
            uid: true,
            flags: true,
            envelope: true,
            labels: true,
            headers: ["list-unsubscribe"],
          },
          { uid: true },
        )) {
          const summary = toSummary(msg, input);
          if (summary) out.push(summary);
          if (config.MAIL_FETCH_DELAY_MS > 0) {
            await sleep(config.MAIL_FETCH_DELAY_MS);
          }
        }
        // Newest first
        out.sort((a, b) => (a.receivedAt < b.receivedAt ? 1 : -1));
        return out.slice(0, limit);
      });
    },

    async getMessage(messageId: string): Promise<MessageDetail | null> {
      const uid = parseUid(messageId);
      if (uid == null) return null;
      return withInboxReadOnly(async (client) => {
        let detail: MessageDetail | null = null;
        for await (const msg of client.fetch(
          String(uid),
          {
            uid: true,
            flags: true,
            envelope: true,
            labels: true,
            headers: ["list-unsubscribe"],
            source: true,
          },
          { uid: true },
        )) {
          const summary = toSummary(msg, {});
          if (!summary) continue;
          const env = msg.envelope;
          const to =
            env?.to?.map((a) => a.address ?? "").filter(Boolean) ?? [];
          const raw = msg.source?.toString("utf8") ?? "";
          let bodyText = raw;
          const textMatch = raw.match(
            /Content-Type:\s*text\/plain[\s\S]*?\r?\n\r?\n([\s\S]*?)(?=\r?\n--|\r?\nContent-Type:|$)/i,
          );
          const htmlMatch = raw.match(
            /Content-Type:\s*text\/html[\s\S]*?\r?\n\r?\n([\s\S]*?)(?=\r?\n--|\r?\nContent-Type:|$)/i,
          );
          if (textMatch?.[1]) bodyText = textMatch[1];
          else if (htmlMatch?.[1]) bodyText = stripHtml(htmlMatch[1]);
          bodyText = bodyText.replace(/\r/g, "").trim().slice(0, 8000);
          detail = { ...summary, to, bodyText };
        }
        log.info("gmail getMessage complete", {
          id: messageId,
          found: Boolean(detail),
        });
        return detail;
      });
    },

    writes: {
      async moveToTrash(messageId: string): Promise<TrashMoveResult> {
        const uid = parseUid(messageId);
        if (uid == null) {
          return { ok: false, messageId, error: "invalid_message_id" };
        }
        try {
          const client = createClient();
          await client.connect();
          let trashPath = "[Gmail]/Trash";
          try {
            trashPath = await resolveTrashPath(client);
          } finally {
            try {
              await client.logout();
            } catch {
              client.close();
            }
          }
          // Prefer special-use \Trash; fall back to Gmail's canonical path.
          if (!/trash|bin/i.test(trashPath)) {
            trashPath = "[Gmail]/Trash";
          }
          await moveUid({ fromMailbox: "INBOX", toMailbox: trashPath, uid });
          log.info("gmail moved to trash", { messageId, trashPath });
          return { ok: true, messageId, trashPath };
        } catch (err) {
          log.error("gmail trash move failed", {
            messageId,
            error: String(err),
          });
          return { ok: false, messageId, error: String(err) };
        }
      },

      async restoreFromTrash(messageId: string): Promise<TrashMoveResult> {
        const uid = parseUid(messageId);
        if (uid == null) {
          return { ok: false, messageId, error: "invalid_message_id" };
        }
        try {
          const client = createClient();
          await client.connect();
          let trashPath = "[Gmail]/Trash";
          try {
            trashPath = await resolveTrashPath(client);
          } finally {
            try {
              await client.logout();
            } catch {
              client.close();
            }
          }
          if (!/trash|bin/i.test(trashPath)) {
            trashPath = "[Gmail]/Trash";
          }
          await moveUid({ fromMailbox: trashPath, toMailbox: "INBOX", uid });
          log.info("gmail restored from trash", { messageId, trashPath });
          return { ok: true, messageId, trashPath };
        } catch (err) {
          log.error("gmail restore failed", {
            messageId,
            error: String(err),
          });
          return { ok: false, messageId, error: String(err) };
        }
      },
    },
  };
}

/** Exported for unit tests — prefer special-use \Trash, else [Gmail]/Trash. */
export function pickTrashPath(
  boxes: { path: string; specialUse?: string | null }[],
): string {
  const special = boxes.find((b) => b.specialUse === "\\Trash");
  if (special?.path) return special.path;
  const named = boxes.find(
    (b) => /\[gmail\]\/trash/i.test(b.path) || /^trash$/i.test(b.path),
  );
  if (named?.path) return named.path;
  return "[Gmail]/Trash";
}
