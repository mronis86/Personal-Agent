import type {
  CleanupSuggestion,
  ListInboxInput,
  MailboxProvider,
  MessageDetail,
  MessageSummary,
} from "./types.js";

const FIXTURES: MessageDetail[] = [
  {
    id: "msg_fixture_001",
    mailbox: "gmail",
    from: "Alice Example <alice@example.com>",
    to: ["you@example.com"],
    subject: "Weekend hike plans",
    receivedAt: "2026-03-07T14:22:00.000Z",
    snippet: "Want to leave Saturday morning around 8?",
    labels: ["INBOX", "PERSONAL"],
    unread: true,
    bodyText:
      "Hey — Want to leave Saturday morning around 8? I can bring snacks.",
  },
  {
    id: "msg_fixture_002",
    mailbox: "gmail",
    from: "Billing Bot <noreply@shop-example.com>",
    to: ["you@example.com"],
    subject: "Your receipt for order #48291",
    receivedAt: "2026-03-07T11:05:00.000Z",
    snippet: "Thanks for your purchase. Order #48291 total $42.18.",
    labels: ["INBOX", "CATEGORY_PURCHASES"],
    unread: true,
    bodyText: "Thanks for your purchase. Order #48291 total $42.18.",
  },
  {
    id: "msg_fixture_003",
    mailbox: "gmail",
    from: "City Library <events@library.example.org>",
    to: ["you@example.com"],
    subject: "Book club meets Thursday",
    receivedAt: "2026-03-06T19:40:00.000Z",
    snippet: "This month we are reading a short essay collection.",
    labels: ["INBOX", "CATEGORY_UPDATES"],
    unread: false,
    bodyText: "This month we are reading a short essay collection. Doors at 6:30pm.",
  },
  {
    id: "msg_fixture_004",
    mailbox: "gmail",
    from: "Deal Digest <digest@promo-example.net>",
    to: ["you@example.com"],
    subject: "Flash sale ends tonight",
    receivedAt: "2026-03-06T08:15:00.000Z",
    snippet: "Up to 40% off items you never asked for.",
    labels: ["INBOX", "CATEGORY_PROMOTIONS"],
    unread: true,
    bodyText: "Up to 40% off. Unsubscribe link at the bottom of this fixture.",
  },
  {
    id: "msg_fixture_005",
    mailbox: "gmail",
    from: "Sam Example <sam@example.com>",
    to: ["you@example.com"],
    subject: "Can you review the draft?",
    receivedAt: "2026-03-05T22:01:00.000Z",
    snippet: "Short draft ready — feedback by Monday is plenty.",
    labels: ["INBOX", "PERSONAL"],
    unread: true,
    bodyText: "Short draft ready for a quick read. Feedback by Monday is plenty.",
  },
];

function matches(message: MessageDetail, query?: string): boolean {
  if (!query?.trim()) return true;
  const q = query.trim().toLowerCase();
  return (
    message.subject.toLowerCase().includes(q) ||
    message.from.toLowerCase().includes(q) ||
    message.snippet.toLowerCase().includes(q) ||
    message.labels.some((l) => l.toLowerCase().includes(q))
  );
}

function toSummary(m: MessageDetail): MessageSummary {
  const { bodyText: _b, to: _t, ...summary } = m;
  return summary;
}

export function createFixtureProvider(
  mailbox: "gmail" | "outlook-web" = "gmail",
): MailboxProvider {
  const messages = FIXTURES.map((m) => ({ ...m, mailbox }));
  return {
    id: mailbox,
    label:
      mailbox === "gmail"
        ? "Personal Gmail (fixture)"
        : "Work Outlook (fixture, experimental)",
    phase: mailbox === "gmail" ? "v1" : "experimental",
    async listMessages(input: ListInboxInput): Promise<MessageSummary[]> {
      const limit = Math.min(Math.max(input.limit ?? 20, 1), 50);
      return messages
        .filter((m) => matches(m, input.query))
        .slice(0, limit)
        .map(toSummary);
    },
    async getMessage(messageId: string): Promise<MessageDetail | null> {
      return messages.find((m) => m.id === messageId) ?? null;
    },
  };
}

export function heuristicCleanup(
  messages: MessageSummary[],
): CleanupSuggestion[] {
  return messages.map((message) => {
    const labels = message.labels.map((l) => l.toUpperCase());
    if (labels.some((l) => l.includes("PROMOTION"))) {
      return {
        messageId: message.id,
        action: "unsubscribe" as const,
        reason: "Promotional mail; consider unsubscribe or archive later.",
      };
    }
    if (labels.some((l) => l.includes("PURCHASE"))) {
      return {
        messageId: message.id,
        action: "label" as const,
        proposedLabel: "Receipts",
        reason: "Purchase receipt; keep under a receipts label.",
      };
    }
    if (!message.unread) {
      return {
        messageId: message.id,
        action: "archive" as const,
        reason: "Already read; candidate for archive once write tools exist.",
      };
    }
    return {
      messageId: message.id,
      action: "keep" as const,
      reason: "Looks personal or actionable; leave in inbox for now.",
    };
  });
}

export { FIXTURES };
