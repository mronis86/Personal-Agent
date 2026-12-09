import { scopeToTab } from "./categories.js";
import { gmailTabFromLabels } from "./gmail-labels.js";
import type {
  CleanupSuggestion,
  GmailTab,
  ListInboxInput,
  MailboxProvider,
  MessageDetail,
  MessageSummary,
  TrashMoveResult,
} from "./types.js";

/**
 * Bump when the fixture set changes so persisted boards from older sample
 * sets are discarded on load.
 */
export const FIXTURE_SET_VERSION = "fixtures-v3-tabs-30";

/**
 * ~30 diverse fake messages for fixture mode / board demos.
 * All addresses use example.com / example.org / example.net.
 */
const FIXTURES: MessageDetail[] = [
  // --- Personal / actionable ---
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
    bodyText: "Hey — Want to leave Saturday morning around 8? I can bring snacks.",
  },
  {
    id: "msg_fixture_002",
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
  {
    id: "msg_fixture_003",
    mailbox: "gmail",
    from: "Jordan Lee <jordan.lee@example.com>",
    to: ["you@example.com"],
    subject: "Dinner next Thursday?",
    receivedAt: "2026-03-04T18:40:00.000Z",
    snippet: "Are you free after 7? Happy to host.",
    labels: ["INBOX", "PERSONAL"],
    unread: false,
    bodyText: "Are you free after 7 next Thursday? Happy to host.",
  },
  {
    id: "msg_fixture_004",
    mailbox: "gmail",
    from: "Priya N. <priya@example.com>",
    to: ["you@example.com"],
    subject: "Photo album from last weekend",
    receivedAt: "2026-02-28T11:15:00.000Z",
    snippet: "Shared a few favorites — no rush to reply.",
    labels: ["INBOX", "PERSONAL"],
    unread: true,
    bodyText: "Shared a few favorites from the weekend. No rush to reply.",
  },

  // --- Receipts (never delete) ---
  {
    id: "msg_fixture_005",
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
    id: "msg_fixture_006",
    mailbox: "gmail",
    from: "CloudHost Billing <billing@cloudhost.example.com>",
    to: ["you@example.com"],
    subject: "Invoice INV-20931 paid",
    receivedAt: "2026-03-01T09:12:00.000Z",
    snippet: "Payment of $18.00 received for invoice INV-20931.",
    labels: ["INBOX", "CATEGORY_PURCHASES"],
    unread: false,
    bodyText: "Payment of $18.00 received for invoice INV-20931.",
  },
  {
    id: "msg_fixture_007",
    mailbox: "gmail",
    from: "Pharmacy Refill <receipts@pharmacy.example.com>",
    to: ["you@example.com"],
    subject: "Pickup receipt — order 7712",
    receivedAt: "2026-02-20T16:05:00.000Z",
    snippet: "Your pickup receipt is attached for order 7712.",
    labels: ["INBOX", "CATEGORY_PURCHASES"],
    unread: false,
    bodyText: "Your pickup receipt is attached for order 7712.",
  },

  // --- Borderline: bank / calendar / recruiter / first contact (NOT delete) ---
  {
    id: "msg_fixture_008",
    mailbox: "gmail",
    from: "Example Bank Alerts <alerts@bank.example.com>",
    to: ["you@example.com"],
    subject: "Security alert: new sign-in",
    receivedAt: "2026-03-06T07:44:00.000Z",
    snippet: "We noticed a new sign-in to your account. If this was you, no action needed.",
    labels: ["INBOX", "CATEGORY_UPDATES"],
    unread: true,
    bodyText: "We noticed a new sign-in to your account. If this was you, no action needed.",
  },
  {
    id: "msg_fixture_009",
    mailbox: "gmail",
    from: "Calendar <calendar-notification@example.com>",
    to: ["you@example.com"],
    subject: "Invitation: Dentist checkup @ Thu Mar 12",
    receivedAt: "2026-03-03T13:20:00.000Z",
    snippet: "You are invited to Dentist checkup on Thursday.",
    labels: ["INBOX", "CATEGORY_UPDATES"],
    unread: true,
    bodyText: "You are invited to Dentist checkup on Thursday March 12 at 10:30am.",
  },
  {
    id: "msg_fixture_010",
    mailbox: "gmail",
    from: "Alex Rivera <alex.rivera@talent.example.com>",
    to: ["you@example.com"],
    subject: "Quick intro — backend role at Northwind",
    receivedAt: "2026-03-02T15:10:00.000Z",
    snippet: "Saw your profile and wondered if you are open to a chat next week.",
    labels: ["INBOX"],
    unread: true,
    bodyText: "Saw your profile and wondered if you are open to a chat next week about a backend role.",
  },
  {
    id: "msg_fixture_011",
    mailbox: "gmail",
    from: "Morgan Chen <morgan.chen@example.com>",
    to: ["you@example.com"],
    subject: "Hello from a mutual friend",
    receivedAt: "2026-02-25T19:05:00.000Z",
    snippet: "Jamie suggested I reach out — first time emailing you.",
    labels: ["INBOX", "PERSONAL"],
    unread: true,
    bodyText: "Jamie suggested I reach out. First time emailing you about the book club.",
  },

  // --- Updates (mostly keep/archive, not delete) ---
  {
    id: "msg_fixture_012",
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
    id: "msg_fixture_013",
    mailbox: "gmail",
    from: "Package Tracker <ship@carrier.example.com>",
    to: ["you@example.com"],
    subject: "Your package was delivered",
    receivedAt: "2026-03-05T12:01:00.000Z",
    snippet: "Delivered today at 11:48am to the front porch.",
    labels: ["INBOX", "CATEGORY_UPDATES"],
    unread: false,
    bodyText: "Delivered today at 11:48am to the front porch.",
  },
  {
    id: "msg_fixture_014",
    mailbox: "gmail",
    from: "School Portal <noreply@school.example.edu>",
    to: ["you@example.com"],
    subject: "Attendance reminder for Friday",
    receivedAt: "2026-03-04T08:00:00.000Z",
    snippet: "Please confirm attendance for Friday's field trip.",
    labels: ["INBOX", "CATEGORY_UPDATES"],
    unread: true,
    bodyText: "Please confirm attendance for Friday's field trip by Wednesday.",
  },

  // --- Promotions that may stay in Promotions (lower confidence) ---
  {
    id: "msg_fixture_015",
    mailbox: "gmail",
    from: "Local Cafe <hello@cafe.example.com>",
    to: ["you@example.com"],
    subject: "New spring menu this week",
    receivedAt: "2026-03-06T10:00:00.000Z",
    snippet: "Stop by for seasonal drinks when you can.",
    labels: ["INBOX", "CATEGORY_PROMOTIONS"],
    unread: true,
    bodyText: "Stop by for seasonal drinks. Gentle cafe update, not junk.",
  },

  // --- Clear Suggested delete candidates ---
  {
    id: "msg_fixture_016",
    mailbox: "gmail",
    from: "Deal Digest <digest@promo-example.net>",
    to: ["you@example.com"],
    subject: "Flash sale ends tonight",
    receivedAt: "2026-03-06T08:15:00.000Z",
    snippet: "Up to 40% off items you never asked for. Unsubscribe anytime.",
    labels: ["INBOX", "CATEGORY_PROMOTIONS"],
    unread: true,
    bodyText: "Up to 40% off. Unsubscribe link at the bottom of this fixture.",
  },
  {
    id: "msg_fixture_017",
    mailbox: "gmail",
    from: "MegaMart Deals <noreply@megamart-promo.example>",
    to: ["you@example.com"],
    subject: "EXPIRED: 70% off weekend flash sale — last chance!",
    receivedAt: "2026-02-01T09:00:00.000Z",
    snippet: "This promo expired. Unsubscribe anytime.",
    labels: ["INBOX", "CATEGORY_PROMOTIONS"],
    unread: false,
    bodyText: "Expired flash sale. Spammy promo footer with unsubscribe.",
  },
  {
    id: "msg_fixture_018",
    mailbox: "gmail",
    from: "Weekly Ads <newsletter@bigbox.example.com>",
    to: ["you@example.com"],
    subject: "Your old newsletter digest from January",
    receivedAt: "2026-01-18T12:00:00.000Z",
    snippet: "Stale newsletter with last month's coupons — unsubscribe.",
    labels: ["INBOX", "CATEGORY_PROMOTIONS"],
    unread: false,
    bodyText: "Stale newsletter with last month's coupons. Unsubscribe footer.",
  },
  {
    id: "msg_fixture_019",
    mailbox: "gmail",
    from: "Social Ping <notify@social.example.com>",
    to: ["you@example.com"],
    subject: "You have 12 new notifications",
    receivedAt: "2026-02-10T21:30:00.000Z",
    snippet: "Old social notifications digest. Unsubscribe from emails.",
    labels: ["INBOX", "CATEGORY_SOCIAL", "CATEGORY_UPDATES"],
    unread: false,
    bodyText: "Old social notifications digest. Unsubscribe from emails.",
  },
  {
    id: "msg_fixture_020",
    mailbox: "gmail",
    from: "Prize Desk <winner@lottery-spam.example>",
    to: ["you@example.com"],
    subject: "Congratulations — you won a free gift card!!!",
    receivedAt: "2026-02-14T04:12:00.000Z",
    snippet: "You won! Click now to claim your free gift. This is spam-like.",
    labels: ["INBOX", "CATEGORY_PROMOTIONS"],
    unread: true,
    bodyText: "You won! Click now to claim your free gift. Obvious spam-like promo.",
  },
  {
    id: "msg_fixture_021",
    mailbox: "gmail",
    from: "Ship Promo <offers@shipshop.example.com>",
    to: ["you@example.com"],
    subject: "Stale shipping promo: free overnight (expired)",
    receivedAt: "2026-01-28T15:45:00.000Z",
    snippet: "Expired free overnight shipping promo. Unsubscribe.",
    labels: ["INBOX", "CATEGORY_PROMOTIONS"],
    unread: false,
    bodyText: "Expired free overnight shipping promo. Unsubscribe.",
  },
  {
    id: "msg_fixture_022",
    mailbox: "gmail",
    from: "AppBoost Marketing <growth@appboost.example.com>",
    to: ["you@example.com"],
    subject: "We miss you — 50% off Pro (sale ends tonight)",
    receivedAt: "2026-02-22T17:00:00.000Z",
    snippet: "App marketing blast with a flash sale ending tonight. Unsubscribe.",
    labels: ["INBOX", "CATEGORY_PROMOTIONS"],
    unread: true,
    bodyText: "App marketing blast with a flash sale ending tonight. Unsubscribe.",
  },
  {
    id: "msg_fixture_023",
    mailbox: "gmail",
    from: "Deal Digest <digest@promo-example.net>",
    to: ["you@example.com"],
    subject: "Flash sale ends tonight (duplicate digest)",
    receivedAt: "2026-03-06T08:16:00.000Z",
    snippet: "Duplicate promo digest — same flash sale, unsubscribe.",
    labels: ["INBOX", "CATEGORY_PROMOTIONS"],
    unread: true,
    bodyText: "Duplicate of the flash sale digest. Unsubscribe.",
  },
  {
    id: "msg_fixture_024",
    mailbox: "gmail",
    from: "Coupon Storm <blast@coupons.example.net>",
    to: ["you@example.com"],
    subject: "Last chance 80% off — expired yesterday",
    receivedAt: "2026-02-05T06:20:00.000Z",
    snippet: "Expired coupon storm. Clear junk. Unsubscribe.",
    labels: ["INBOX", "CATEGORY_PROMOTIONS"],
    unread: false,
    bodyText: "Expired coupon storm. Clear junk. Unsubscribe.",
  },

  // --- Other ---
  {
    id: "msg_fixture_025",
    mailbox: "gmail",
    from: "HOA Board <board@hoa.example.org>",
    to: ["you@example.com"],
    subject: "Parking policy draft for comment",
    receivedAt: "2026-03-01T20:10:00.000Z",
    snippet: "Please skim the draft before the Tuesday meeting.",
    labels: ["INBOX"],
    unread: false,
    bodyText: "Please skim the draft parking policy before the Tuesday meeting.",
  },
  {
    id: "msg_fixture_026",
    mailbox: "gmail",
    from: "Utilities Co <noreply@utility.example.com>",
    to: ["you@example.com"],
    subject: "Your February statement is ready",
    receivedAt: "2026-02-27T09:30:00.000Z",
    snippet: "February statement is available in your account.",
    labels: ["INBOX", "CATEGORY_UPDATES"],
    unread: false,
    bodyText: "February statement is available in your account.",
  },
  {
    id: "msg_fixture_027",
    mailbox: "gmail",
    from: "Open Source Weekly <news@oss.example.org>",
    to: ["you@example.com"],
    subject: "OSS Weekly #411",
    receivedAt: "2026-02-18T11:11:00.000Z",
    snippet: "This week in open source — optional reading.",
    labels: ["INBOX", "CATEGORY_UPDATES"],
    unread: false,
    bodyText: "This week in open source — optional reading, not a flash sale.",
  },
  {
    id: "msg_fixture_028",
    mailbox: "gmail",
    from: "Travel Points <points@airline.example.com>",
    to: ["you@example.com"],
    subject: "Your points balance update",
    receivedAt: "2026-02-12T14:00:00.000Z",
    snippet: "You have 12,400 points. No sale language.",
    labels: ["INBOX", "CATEGORY_UPDATES"],
    unread: false,
    bodyText: "You have 12,400 points. Status update only.",
  },
  {
    id: "msg_fixture_029",
    mailbox: "gmail",
    from: "Neighborly List <mods@neighborhood.example.org>",
    to: ["you@example.com"],
    subject: "Lost cat spotted near Oak St",
    receivedAt: "2026-03-07T01:05:00.000Z",
    snippet: "Community note — orange tabby near Oak Street.",
    labels: ["INBOX"],
    unread: true,
    bodyText: "Community note — orange tabby near Oak Street last night.",
  },
  {
    id: "msg_fixture_030",
    mailbox: "gmail",
    from: "Tool Vendor <sales@devtools.example.com>",
    to: ["you@example.com"],
    subject: "Webinar recording: debugging tips",
    receivedAt: "2026-02-08T16:45:00.000Z",
    snippet: "Recording link for last week's webinar.",
    labels: ["INBOX", "CATEGORY_UPDATES"],
    unread: false,
    bodyText: "Recording link for last week's webinar on debugging tips.",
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

/** Explicit fixture tab map so every sample lands in a Gmail bucket. */
const FIXTURE_TAB_BY_ID: Record<string, GmailTab> = {
  msg_fixture_001: "Primary",
  msg_fixture_002: "Primary",
  msg_fixture_003: "Primary",
  msg_fixture_004: "Primary",
  msg_fixture_005: "Primary", // receipt
  msg_fixture_006: "Primary",
  msg_fixture_007: "Primary",
  msg_fixture_008: "Updates", // bank alert
  msg_fixture_009: "Primary", // calendar invite
  msg_fixture_010: "Primary", // recruiter
  msg_fixture_011: "Primary",
  msg_fixture_012: "Updates",
  msg_fixture_013: "Updates",
  msg_fixture_014: "Updates",
  msg_fixture_015: "Promotions",
  msg_fixture_016: "Promotions",
  msg_fixture_017: "Promotions",
  msg_fixture_018: "Promotions",
  msg_fixture_019: "Social",
  msg_fixture_020: "Promotions",
  msg_fixture_021: "Promotions",
  msg_fixture_022: "Promotions",
  msg_fixture_023: "Promotions",
  msg_fixture_024: "Promotions",
  msg_fixture_025: "Primary",
  msg_fixture_026: "Updates",
  msg_fixture_027: "Updates",
  msg_fixture_028: "Updates",
  msg_fixture_029: "Primary",
  msg_fixture_030: "Updates",
};

function ensureCategoryLabel(labels: string[], tab: GmailTab): string[] {
  const hasCat = labels.some((l) => /CATEGORY_/i.test(l));
  if (hasCat) return labels;
  const map: Record<GmailTab, string> = {
    Primary: "CATEGORY_PERSONAL",
    Promotions: "CATEGORY_PROMOTIONS",
    Social: "CATEGORY_SOCIAL",
    Updates: "CATEGORY_UPDATES",
    Forums: "CATEGORY_FORUMS",
  };
  return [...labels, map[tab]];
}

function toSummary(m: MessageDetail): MessageSummary {
  const { bodyText: _b, to: _t, ...summary } = m;
  const gmailTab =
    summary.gmailTab ??
    FIXTURE_TAB_BY_ID[m.id] ??
    gmailTabFromLabels(summary.labels) ??
    "Primary";
  const labels = ensureCategoryLabel(summary.labels, gmailTab);
  const hasListUnsubscribe =
    summary.hasListUnsubscribe ??
    /unsubscribe/i.test(`${summary.subject} ${summary.snippet} ${m.bodyText}`);
  return { ...summary, labels, gmailTab, hasListUnsubscribe };
}

/** Deterministic junk signals (fixture + live heuristic). LLM never invents deletes. */
const JUNK_RE =
  /(sale|% off|flash|deal|unsubscribe|promo|spam|win a|you won|free gift|expired|last chance|coupon|newsletter digest|notifications|you have \d+ new)/i;

const CLEAR_JUNK_RE =
  /expired|last chance|ends tonight|flash sale|you won|free gift|duplicate digest|stale|old newsletter|coupon storm|old social|notifications digest|you have \d+ new notification/i;

const PROTECTED_SENDER_RE =
  /(bank\.example|calendar-notification@example|talent\.example|pharmacy\.example|cloudhost\.example|school\.example)/i;

export function createFixtureProvider(
  mailbox: "gmail" | "outlook-web" = "gmail",
): MailboxProvider {
  const messages = FIXTURES.map((m) => ({ ...m, mailbox }));
  const trashed = new Set<string>();

  return {
    id: mailbox,
    label:
      mailbox === "gmail"
        ? "Personal Gmail (fixture)"
        : "Work Outlook (fixture, experimental)",
    phase: mailbox === "gmail" ? "v1" : "experimental",
    async listMessages(input: ListInboxInput): Promise<MessageSummary[]> {
      // Fixture mode returns the full matching sample set for the selected tab(s).
      const scope = input.scope ?? "primary";
      const wanted = scopeToTab(scope);
      // Fixture samples are small — only honor an explicit perTabLimit.
      const perTab = Math.max(1, input.perTabLimit ?? 1000);
      const all = messages
        .filter((m) => !trashed.has(m.id))
        .filter((m) => matches(m, input.query))
        .map(toSummary);

      if (wanted === "all") {
        const tabs: GmailTab[] = [
          "Primary",
          "Promotions",
          "Social",
          "Updates",
        ];
        const out: MessageSummary[] = [];
        for (const tab of tabs) {
          out.push(...all.filter((m) => m.gmailTab === tab).slice(0, perTab));
        }
        return out;
      }
      return all.filter((m) => m.gmailTab === wanted);
    },
    async getMessage(messageId: string): Promise<MessageDetail | null> {
      if (trashed.has(messageId)) return null;
      const found = messages.find((m) => m.id === messageId);
      if (!found) return null;
      return { ...found, ...toSummary(found), bodyText: found.bodyText, to: found.to };
    },
    async testConnection() {
      return {
        ok: true,
        inboxCount: messages.filter((m) => !trashed.has(m.id)).length,
        trashPath: "[Gmail]/Trash",
        host: "fixture",
        user: "fixture@example.com",
      };
    },
    writes: {
      async moveToTrash(messageId: string): Promise<TrashMoveResult> {
        if (!messages.some((m) => m.id === messageId)) {
          return { ok: false, messageId, error: "not_found", simulated: true };
        }
        trashed.add(messageId);
        return { ok: true, messageId, simulated: true };
      },
      async restoreFromTrash(messageId: string): Promise<TrashMoveResult> {
        if (!messages.some((m) => m.id === messageId)) {
          return { ok: false, messageId, error: "not_found", simulated: true };
        }
        trashed.delete(messageId);
        return { ok: true, messageId, simulated: true };
      },
    },
  };
}

export function heuristicCleanup(
  messages: MessageSummary[],
): CleanupSuggestion[] {
  return messages.map((message) => {
    const labels = message.labels.map((l) => l.toUpperCase());
    const blob = `${message.subject} ${message.snippet}`;
    const protectedSender = PROTECTED_SENDER_RE.test(message.from);
    const tab = message.gmailTab ?? null;
    const hasUnsub = Boolean(message.hasListUnsubscribe);

    // Never suggest delete for personal / receipts / protected senders.
    // Primary-tab mail is protected unless it is unmistakably clear junk.
    if (
      protectedSender ||
      labels.some((l) => l.includes("PERSONAL")) ||
      labels.some((l) => l.includes("PURCHASE")) ||
      (tab === "Primary" && !CLEAR_JUNK_RE.test(blob))
    ) {
      if (labels.some((l) => l.includes("PURCHASE"))) {
        return {
          messageId: message.id,
          action: "label" as const,
          proposedLabel: "Receipts",
          reason: "Purchase receipt; keep under a receipts label.",
          confidence: 0.9,
        };
      }
      return {
        messageId: message.id,
        action: "keep" as const,
        reason: "Looks personal, financial, or otherwise protected — keep.",
        confidence: 0.92,
      };
    }

    const socialNoise =
      (tab === "Social" || labels.some((l) => l.includes("SOCIAL"))) &&
      /notification/i.test(blob);

    const gmailPromoOrSocial = tab === "Promotions" || tab === "Social";
    const promoLabel = labels.some((l) => l.includes("PROMOTION"));

    if (promoLabel || gmailPromoOrSocial || socialNoise || JUNK_RE.test(blob)) {
      const clearJunk = CLEAR_JUNK_RE.test(blob) || socialNoise;
      let confidence = 0.68;
      let reason = "Soft promo — review before delete.";

      if (clearJunk) {
        confidence = 0.93;
        reason =
          "Expired promo / spam-like / stale notification junk — Suggested delete (heuristic).";
      } else if (gmailPromoOrSocial && hasUnsub) {
        // Strong live-Gmail signal: Promotions/Social tab + List-Unsubscribe.
        confidence = 0.88;
        reason = `Gmail ${tab} tab with List-Unsubscribe — delete candidate (heuristic).`;
      } else if (
        (gmailPromoOrSocial || promoLabel) &&
        /sale|% off|unsubscribe|flash|deal/i.test(blob)
      ) {
        confidence = 0.86;
        reason = "Promotional junk with low personal value.";
      } else if (hasUnsub && (promoLabel || gmailPromoOrSocial)) {
        confidence = 0.82;
        reason = "Promo/Social + List-Unsubscribe — delete candidate.";
      } else if (gmailPromoOrSocial) {
        // Lean toward delete but stay below auto-Suggested-delete without stronger signals.
        confidence = 0.74;
        reason = `Gmail ${tab} tab — delete-leaning; review before trash.`;
      }

      if (confidence >= 0.8) {
        return {
          messageId: message.id,
          action: "delete" as const,
          reason,
          confidence,
        };
      }
      return {
        messageId: message.id,
        action: "unsubscribe" as const,
        reason,
        confidence: Math.min(confidence, 0.72),
      };
    }

    if (
      (tab === "Updates" || labels.some((l) => l.includes("UPDATE"))) &&
      !message.unread
    ) {
      return {
        messageId: message.id,
        action: "archive" as const,
        reason: "Already-read update; candidate for archive later.",
        confidence: 0.6,
      };
    }

    if (!message.unread) {
      return {
        messageId: message.id,
        action: "archive" as const,
        reason: "Already read; leave for later cleanup.",
        confidence: 0.55,
      };
    }

    return {
      messageId: message.id,
      action: "keep" as const,
      reason: "Looks personal or actionable; leave in inbox for now.",
      confidence: 0.7,
    };
  });
}

export { FIXTURES };
