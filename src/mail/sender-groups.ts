/**
 * Sender + subtype clustering for the "Sender Search" board mode.
 *
 * Heuristics (deterministic, documented for PR / operators):
 *
 * **Sender key** — normalize display name (lowercased, trimmed) + email domain.
 * Same brand with different local-parts (auto-confirm@, order-update@) still
 * clusters when the display name or registrable domain matches.
 *
 * **Subtype** (first match wins):
 * 1. Shipping — shipped / tracking / out for delivery / delivered / package.
 * 2. Receipts — receipt / invoice / payment received / "your receipt" / purchase
 *    labels (CATEGORY_PURCHASES). Checked before Orders so "receipt for order #…"
 *    stays Receipts.
 * 3. Orders — order # / "your order" / "ordered" / "preparing your order".
 * 4. Promo/Marketing — List-Unsubscribe + sale/deal language, or bulk sender +
 *    promo language, or Gmail Promotions tab with marketing cues.
 * 5. Other — everything else (account messages, support, personal, etc.).
 *
 * Grouping runs on header-level fields only (from, subject, snippet, labels,
 * hasListUnsubscribe). No LLM required.
 */

import { extractListUnsubscribeUrl } from "./gmail-labels.js";
import type { MessageSummary } from "./types.js";

export { extractListUnsubscribeUrl };

export type SenderSubtype =
  | "Orders"
  | "Shipping"
  | "Receipts"
  | "Promo/Marketing"
  | "Other";

export const SENDER_SUBTYPES: SenderSubtype[] = [
  "Orders",
  "Shipping",
  "Receipts",
  "Promo/Marketing",
  "Other",
];

export type ParsedSender = {
  displayName: string;
  email: string;
  domain: string;
  /** Stable cluster key: `displayname|domain` */
  key: string;
};

export type GroupableMessage = Pick<
  MessageSummary,
  | "id"
  | "from"
  | "subject"
  | "snippet"
  | "labels"
  | "hasListUnsubscribe"
  | "gmailTab"
> & {
  listUnsubscribeUrl?: string | null;
  category?: string;
  action?: string;
};

export type SenderGroup = {
  key: string;
  displayName: string;
  domain: string;
  subtype: SenderSubtype;
  count: number;
  sampleSubjects: string[];
  messageIds: string[];
  hasListUnsubscribe: boolean;
  listUnsubscribeUrl: string | null;
  /** How many cards in this group are Suggested delete */
  deleteCount: number;
};

const ORDER_RE =
  /\b(order\s*#?\s*\d+|your order|ordered|order confirmation|preparing your order|order (?:has been )?placed|thanks for (?:your )?order)\b/i;

const SHIPPING_RE =
  /\b(shipped|shipping|out for delivery|delivered|tracking|track your package|package (?:was )?delivered|on the way|in transit)\b/i;

const RECEIPT_RE =
  /\b(receipt|invoice|payment (?:of|received)|your receipt|paid|billing statement|purchase confirmation)\b/i;

const PROMO_RE =
  /(sale|% off|\$\d+|last hours?|last chance|shop now|free shipping|deal|flash|coupon|promo|ends tonight|from \$\d+)/i;

const BULK_SENDER_RE =
  /(noreply|no-reply|no_reply|donotreply|do-not-reply|newsletter|digest|notify|notifications?|marketing|promo|offers?|info@|information@|hello@|hi@|team@|news@|mailer|updates@|sales@)/i;

export function parseSender(from: string): ParsedSender {
  const raw = (from || "").trim();
  const angle = /^(.*?)\s*<([^>]+)>\s*$/.exec(raw);
  let displayName = "";
  let email = "";
  if (angle) {
    displayName = angle[1].replace(/^["']|["']$/g, "").trim();
    email = angle[2].trim().toLowerCase();
  } else if (raw.includes("@")) {
    email = raw.toLowerCase();
    displayName = raw.split("@")[0] || "";
  } else {
    displayName = raw;
  }
  const domain = email.includes("@")
    ? email.split("@").pop()!.toLowerCase()
    : "unknown";
  const nameKey = (displayName || email.split("@")[0] || "unknown")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();
  return {
    displayName: displayName || email || "(unknown)",
    email,
    domain,
    key: `${nameKey}|${domain}`,
  };
}

/** Alias used by triage feedback overrides (email-local when present). */
export function normalizeSenderEmail(sender: string): string {
  const s = sender.trim().toLowerCase();
  const m = /<([^>]+)>/.exec(s);
  return (m?.[1] ?? s).trim();
}

export function classifySubtype(message: GroupableMessage): SenderSubtype {
  const blob = `${message.subject || ""} ${message.snippet || ""}`;
  const labels = (message.labels || []).map((l) => l.toUpperCase());
  const hasPurchase = labels.some((l) => l.includes("PURCHASE"));
  const hasUnsub = Boolean(message.hasListUnsubscribe);
  const bulk = BULK_SENDER_RE.test(message.from || "");
  const promoLang = PROMO_RE.test(blob);
  const tab = message.gmailTab;

  // Shipping before Orders so "Your order has shipped" lands in Shipping.
  // Receipts before Orders so "receipt for order #…" is Receipts, not Orders.
  if (SHIPPING_RE.test(blob)) return "Shipping";
  if (RECEIPT_RE.test(blob) || hasPurchase) return "Receipts";
  if (ORDER_RE.test(blob)) return "Orders";
  if (
    (hasUnsub && (promoLang || bulk)) ||
    (promoLang && bulk) ||
    (tab === "Promotions" && (promoLang || hasUnsub || bulk))
  ) {
    return "Promo/Marketing";
  }
  return "Other";
}

function groupSortKey(g: SenderGroup): string {
  return `${g.displayName.toLowerCase()}\0${g.subtype}\0${g.domain}`;
}

/**
 * Cluster messages into sender × subtype groups.
 * Sample subjects: up to 3 unique subjects, newest-first if receivedAt exists.
 */
export function clusterBySender(
  messages: GroupableMessage[],
): SenderGroup[] {
  type Acc = {
    key: string;
    displayName: string;
    domain: string;
    subtype: SenderSubtype;
    messageIds: string[];
    subjects: string[];
    hasListUnsubscribe: boolean;
    listUnsubscribeUrl: string | null;
    deleteCount: number;
  };

  const map = new Map<string, Acc>();

  for (const m of messages) {
    const parsed = parseSender(m.from);
    const subtype = classifySubtype(m);
    const groupKey = `${parsed.key}|${subtype}`;
    let acc = map.get(groupKey);
    if (!acc) {
      acc = {
        key: groupKey,
        displayName: parsed.displayName,
        domain: parsed.domain,
        subtype,
        messageIds: [],
        subjects: [],
        hasListUnsubscribe: false,
        listUnsubscribeUrl: null,
        deleteCount: 0,
      };
      map.set(groupKey, acc);
    }
    acc.messageIds.push(m.id);
    const subj = (m.subject || "(no subject)").trim();
    if (subj && !acc.subjects.includes(subj) && acc.subjects.length < 3) {
      acc.subjects.push(subj);
    }
    if (m.hasListUnsubscribe) acc.hasListUnsubscribe = true;
    if (!acc.listUnsubscribeUrl && m.listUnsubscribeUrl) {
      acc.listUnsubscribeUrl = m.listUnsubscribeUrl;
    }
    if (m.category === "Delete" || m.action === "delete") {
      acc.deleteCount += 1;
    }
  }

  return [...map.values()]
    .map(
      (acc): SenderGroup => ({
        key: acc.key,
        displayName: acc.displayName,
        domain: acc.domain,
        subtype: acc.subtype,
        count: acc.messageIds.length,
        sampleSubjects: acc.subjects.slice(0, 3),
        messageIds: acc.messageIds,
        hasListUnsubscribe: acc.hasListUnsubscribe,
        listUnsubscribeUrl: acc.listUnsubscribeUrl,
        deleteCount: acc.deleteCount,
      }),
    )
    .sort((a, b) => {
      const byName = groupSortKey(a).localeCompare(groupSortKey(b));
      if (byName !== 0) return byName;
      return b.count - a.count;
    });
}

/** Progress-friendly counts for the Working bar. */
export function summarizeGroupCounts(groups: SenderGroup[]): {
  groupCount: number;
  senderCount: number;
  bySubtype: Partial<Record<SenderSubtype, number>>;
} {
  const senders = new Set(groups.map((g) => `${g.displayName}|${g.domain}`));
  const bySubtype: Partial<Record<SenderSubtype, number>> = {};
  for (const g of groups) {
    bySubtype[g.subtype] = (bySubtype[g.subtype] || 0) + g.count;
  }
  return {
    groupCount: groups.length,
    senderCount: senders.size,
    bySubtype,
  };
}

/**
 * UI rollup: one collapsed row per sender (display name + domain), with
 * subtype buckets nested underneath for expand. Subjects listed per subtype.
 */
export type SenderRollup = {
  key: string;
  displayName: string;
  domain: string;
  count: number;
  messageIds: string[];
  hasListUnsubscribe: boolean;
  listUnsubscribeUrl: string | null;
  deleteCount: number;
  subtypes: Array<{
    subtype: SenderSubtype;
    count: number;
    subjects: string[];
    messageIds: string[];
  }>;
};

export function rollupBySender(messages: GroupableMessage[]): SenderRollup[] {
  type SubAcc = {
    subtype: SenderSubtype;
    messageIds: string[];
    subjects: string[];
  };
  type Acc = {
    key: string;
    displayName: string;
    domain: string;
    messageIds: string[];
    hasListUnsubscribe: boolean;
    listUnsubscribeUrl: string | null;
    deleteCount: number;
    subtypes: Map<SenderSubtype, SubAcc>;
  };

  const map = new Map<string, Acc>();

  for (const m of messages) {
    const parsed = parseSender(m.from);
    const subtype = classifySubtype(m);
    const senderKey = parsed.key;
    let acc = map.get(senderKey);
    if (!acc) {
      acc = {
        key: senderKey,
        displayName: parsed.displayName,
        domain: parsed.domain,
        messageIds: [],
        hasListUnsubscribe: false,
        listUnsubscribeUrl: null,
        deleteCount: 0,
        subtypes: new Map(),
      };
      map.set(senderKey, acc);
    }
    acc.messageIds.push(m.id);
    if (m.hasListUnsubscribe) acc.hasListUnsubscribe = true;
    if (!acc.listUnsubscribeUrl && m.listUnsubscribeUrl) {
      acc.listUnsubscribeUrl = m.listUnsubscribeUrl;
    }
    if (m.category === "Delete" || m.action === "delete") {
      acc.deleteCount += 1;
    }
    let sub = acc.subtypes.get(subtype);
    if (!sub) {
      sub = { subtype, messageIds: [], subjects: [] };
      acc.subtypes.set(subtype, sub);
    }
    sub.messageIds.push(m.id);
    const subj = (m.subject || "(no subject)").trim();
    if (subj) sub.subjects.push(subj);
  }

  const subtypeOrder: SenderSubtype[] = [
    "Orders",
    "Shipping",
    "Receipts",
    "Promo/Marketing",
    "Other",
  ];

  return [...map.values()]
    .map(
      (acc): SenderRollup => ({
        key: acc.key,
        displayName: acc.displayName,
        domain: acc.domain,
        count: acc.messageIds.length,
        messageIds: acc.messageIds,
        hasListUnsubscribe: acc.hasListUnsubscribe,
        listUnsubscribeUrl: acc.listUnsubscribeUrl,
        deleteCount: acc.deleteCount,
        subtypes: subtypeOrder
          .filter((s) => acc.subtypes.has(s))
          .map((s) => {
            const sub = acc.subtypes.get(s)!;
            return {
              subtype: sub.subtype,
              count: sub.messageIds.length,
              subjects: sub.subjects,
              messageIds: sub.messageIds,
            };
          }),
      }),
    )
    .sort((a, b) => {
      const byName = a.displayName
        .toLowerCase()
        .localeCompare(b.displayName.toLowerCase());
      if (byName !== 0) return byName;
      return b.count - a.count;
    });
}
