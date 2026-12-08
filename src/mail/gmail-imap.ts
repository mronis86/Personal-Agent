import { ImapFlow } from "imapflow";
import type { AppConfig } from "../config.js";
import { log } from "../logger.js";
import type {
  ListInboxInput,
  MailboxProvider,
  MessageDetail,
  MessageSummary,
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

/**
 * Read-only Gmail IMAP provider.
 * Opens INBOX with readonly:true and never sets flags.
 */
export function createGmailImapProvider(config: AppConfig): MailboxProvider {
  async function withClient<T>(fn: (client: ImapFlow) => Promise<T>): Promise<T> {
    if (!config.GMAIL_USER || !config.GMAIL_APP_PASSWORD) {
      throw new Error(
        "Gmail IMAP is not configured. Set GMAIL_USER and GMAIL_APP_PASSWORD.",
      );
    }
    const client = new ImapFlow({
      host: config.GMAIL_HOST,
      port: config.GMAIL_PORT,
      secure: true,
      auth: {
        user: config.GMAIL_USER,
        pass: config.GMAIL_APP_PASSWORD,
      },
      logger: false,
    });
    await client.connect();
    try {
      // readonly: true — no flag changes, no deletes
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

  return {
    id: "gmail",
    label: "Personal Gmail (IMAP read-only)",
    phase: "v1",
    async listMessages(input: ListInboxInput): Promise<MessageSummary[]> {
      const limit = Math.min(
        Math.max(input.limit ?? config.MAIL_BATCH_SIZE, 1),
        50,
      );
      return withClient(async (client) => {
        const mailbox = client.mailbox;
        if (!mailbox) return [];
        const exists = Number(mailbox.exists ?? 0);
        if (exists === 0) return [];
        const start = Math.max(1, exists - limit + 1);
        const range = `${start}:*`;
        const out: MessageSummary[] = [];
        // Sequential fetch — low memory on a slow laptop
        for await (const msg of client.fetch(range, {
          uid: true,
          flags: true,
          envelope: true,
          bodyStructure: true,
          source: false,
        })) {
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
          const snippet = subject.slice(0, 140);
          if (input.query) {
            const q = input.query.toLowerCase();
            if (
              !subject.toLowerCase().includes(q) &&
              !from.toLowerCase().includes(q)
            ) {
              continue;
            }
          }
          out.push({
            id: `gmail-uid-${msg.uid}`,
            mailbox: "gmail",
            from,
            subject,
            receivedAt,
            snippet,
            labels: unread ? ["INBOX", "UNREAD"] : ["INBOX"],
            unread,
          });
          if (config.MAIL_FETCH_DELAY_MS > 0) {
            await sleep(config.MAIL_FETCH_DELAY_MS);
          }
        }
        return out.reverse().slice(0, limit);
      });
    },
    async getMessage(messageId: string): Promise<MessageDetail | null> {
      const m = /^gmail-uid-(\d+)$/.exec(messageId);
      if (!m) return null;
      const uid = Number(m[1]);
      return withClient(async (client) => {
        let detail: MessageDetail | null = null;
        for await (const msg of client.fetch(
          { uid },
          {
            uid: true,
            flags: true,
            envelope: true,
            source: true,
          },
        )) {
          const env = msg.envelope;
          const from =
            env?.from
              ?.map((a) =>
                a.name ? `${a.name} <${a.address ?? ""}>` : (a.address ?? ""),
              )
              .join(", ") || "(unknown)";
          const to =
            env?.to?.map((a) => a.address ?? "").filter(Boolean) ?? [];
          const subject = env?.subject ?? "(no subject)";
          const receivedAt = (env?.date ?? new Date()).toISOString();
          const unread = !(msg.flags?.has("\\Seen") ?? false);
          const raw = msg.source?.toString("utf8") ?? "";
          // Prefer text/plain-ish content without logging bodies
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
          detail = {
            id: messageId,
            mailbox: "gmail",
            from,
            to,
            subject,
            receivedAt,
            snippet: subject.slice(0, 140),
            labels: unread ? ["INBOX", "UNREAD"] : ["INBOX"],
            unread,
            bodyText,
          };
        }
        log.info("gmail getMessage complete", { id: messageId, found: Boolean(detail) });
        return detail;
      });
    },
  };
}
