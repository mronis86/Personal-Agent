/**
 * Sender + subtype clustering for the "Sender Search" board mode.
 *
 * Heuristics (deterministic, documented for PR / operators):
 *
 * **Sender key** — normalize display name (brand token) + registrable domain so
 * Credit Karma / creditkarma.com / email.creditkarma.com variants merge into one
 * top-level group. Shared hosts (gmail.com, …) stay keyed by display name so
 * people do not collapse together.
 *
 * **Subtype** (first match wins, nested under the sender on expand):
 * 1. Shipping — shipped / tracking / out for delivery / delivered / package.
 * 2. Receipts — receipt / invoice / payment received / "your receipt" / purchase
 *    labels (CATEGORY_PURCHASES). Checked before Orders so "receipt for order #…"
 *    stays Receipts.
 * 3. Orders — order # / "your order" / "ordered" / "preparing your order".
 * 4. Promo/Marketing — List-Unsubscribe + sale/deal language, or bulk sender +
 *    promo language, or Gmail Promotions tab with marketing cues.
 * 5. Other — everything else (account messages, support, personal, etc.).
 *
 * **List order** — Brand-level Sender Search rows sort by total emails,
 * largest first; nested subtypes under a brand use the same count order.
 * Ties break by display name / subtype label (case-insensitive). Occasional
 * senders (only 1–2 emails, no clear cleanup signals) still collapse under an
 * "Occasional senders" bucket at the bottom. Cleanup score only decides that
 * bucket; it does not rank the list.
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

/** Synthetic rollup key for deprioritized 1–2 email senders. */
export const LOW_VOLUME_BUCKET_KEY = "__other_low_volume__";
/** Collapsed bucket for senders with only 1–2 emails that aren’t clear cleanup. */
export const LOW_VOLUME_BUCKET_LABEL = "Occasional senders";
export const LOW_VOLUME_BUCKET_HINT =
  "Senders with only 1–2 emails that aren’t clear cleanup targets";

/** Personal / webmail hosts — do not merge different people by domain alone. */
const SHARED_MAIL_HOSTS = new Set([
  "gmail.com",
  "googlemail.com",
  "yahoo.com",
  "ymail.com",
  "outlook.com",
  "hotmail.com",
  "live.com",
  "msn.com",
  "icloud.com",
  "me.com",
  "mac.com",
  "aol.com",
  "proton.me",
  "protonmail.com",
  "pm.me",
  "hey.com",
  "fastmail.com",
]);

/** Common multi-part public suffixes (keep small; enough for brand domains). */
const MULTI_PART_TLDS = new Set([
  "co.uk",
  "org.uk",
  "ac.uk",
  "gov.uk",
  "com.au",
  "net.au",
  "co.nz",
  "co.jp",
  "com.br",
  "co.in",
]);

/** Leftmost labels commonly used by ESP / marketing senders. */
const MARKETING_LABELS = new Set([
  "email",
  "mail",
  "e",
  "m",
  "go",
  "click",
  "news",
  "newsletter",
  "updates",
  "info",
  "notify",
  "notification",
  "notifications",
  "marketing",
  "promo",
  "offers",
  "hello",
  "team",
  "noreply",
  "no-reply",
  "support",
  "help",
  "billing",
  "account",
  "store",
  "shop",
  "md",
  "em",
  "nl",
  "list",
  "lists",
  "send",
  "sender",
  "smtp",
  "bounce",
]);

/** Reserve brand.example.com (and friends) for fixtures / docs. */
const EXAMPLE_ROOTS = new Set(["example.com", "example.org", "example.net"]);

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

/** Well-known brand tokens → human header labels (Google, not Google Business Profile). */
const BRAND_LABELS: Record<string, string> = {
  google: "Google",
  amazon: "Amazon",
  creditkarma: "Credit Karma",
  youtube: "YouTube",
  microsoft: "Microsoft",
  apple: "Apple",
  facebook: "Facebook",
  meta: "Meta",
  linkedin: "LinkedIn",
  netflix: "Netflix",
  paypal: "PayPal",
  ebay: "eBay",
  walmart: "Walmart",
  target: "Target",
};

export type ParsedSender = {
  displayName: string;
  email: string;
  /** Registrable / brand domain (email.creditkarma.com → creditkarma.com) */
  domain: string;
  /** Alphanumeric brand token used in the cluster key */
  brandToken: string;
  /** Stable cluster key: `brand|registrableDomain` */
  key: string;
};

/** Title-case or mapped label for a brand token (google → Google). */
export function brandLabelFromToken(token: string): string {
  const t = normalizeBrandToken(token);
  if (!t) return "(unknown)";
  if (BRAND_LABELS[t]) return BRAND_LABELS[t]!;
  return t.charAt(0).toUpperCase() + t.slice(1);
}

function isExactOrDomainStyleBrand(name: string, brandToken: string): boolean {
  const tok = normalizeBrandToken(name);
  const token = normalizeBrandToken(brandToken);
  if (!tok || !token) return false;
  if (tok === token) return true;
  // "Amazon.com" → amazoncom
  return tok === `${token}com` || tok === `${token}net` || tok === `${token}org`;
}

function isProductLineName(name: string, brandToken: string): boolean {
  const tok = normalizeBrandToken(name);
  const token = normalizeBrandToken(brandToken);
  if (!tok || !token || token.length < 4) return false;
  if (tok === token) return false;
  // "Google Business Profile" / "Google Photos" contain brand token.
  return tok.includes(token);
}

/**
 * Pick a master-row label: exact brand matches (e.g. "Google", "Credit Karma")
 * beat product lines ("Google Business Profile"). Unrelated display names
 * (e.g. "Deal Bot" on deals.example.com) stay as-is.
 */
export function preferBrandDisplayName(
  names: string[],
  brandToken: string,
  domain: string,
): string {
  const token = normalizeBrandToken(brandToken);
  const cleaned = names
    .map((n) => String(n || "").trim())
    .filter((n) => n && !n.includes("@"));
  if (!cleaned.length) return brandLabelFromToken(token);

  const exact = cleaned.filter((n) => isExactOrDomainStyleBrand(n, token));
  if (exact.length) {
    if (BRAND_LABELS[token]) return BRAND_LABELS[token]!;
    exact.sort((a, b) => {
      const space = (b.includes(" ") ? 1 : 0) - (a.includes(" ") ? 1 : 0);
      if (space !== 0) return space;
      return a.length - b.length;
    });
    return exact[0]!;
  }

  const productLines = cleaned.filter((n) => isProductLineName(n, token));
  if (productLines.length && !SHARED_MAIL_HOSTS.has(domain) && token) {
    return brandLabelFromToken(token);
  }

  cleaned.sort((a, b) => {
    const space = (b.includes(" ") ? 1 : 0) - (a.includes(" ") ? 1 : 0);
    if (space !== 0) return space;
    return b.length - a.length;
  });
  return cleaned[0]!;
}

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

/**
 * Strip marketing / ESP subdomains down to the registrable (brand) domain.
 * email.creditkarma.com → creditkarma.com; mail.amazon.co.uk → amazon.co.uk.
 * Preserves brand.example.com for fixtures.
 */
export function registrableDomain(domain: string): string {
  const d = String(domain || "")
    .toLowerCase()
    .replace(/^\.+|\.+$/g, "")
    .trim();
  if (!d || d === "unknown") return "unknown";
  let parts = d.split(".").filter(Boolean);
  while (parts.length > 2 && MARKETING_LABELS.has(parts[0]!)) {
    parts = parts.slice(1);
  }
  if (parts.length <= 2) return parts.join(".");
  const last2 = parts.slice(-2).join(".");
  if (MULTI_PART_TLDS.has(last2) || EXAMPLE_ROOTS.has(last2)) {
    return parts.slice(-3).join(".");
  }
  return last2;
}

/** Alphanumeric brand token: "Credit Karma" → "creditkarma". */
export function normalizeBrandToken(name: string): string {
  return String(name || "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "");
}

function domainBrandToken(domain: string): string {
  const root = registrableDomain(domain);
  if (root === "unknown") return "";
  // Leftmost label of the registrable domain is the brand:
  // creditkarma.com → creditkarma; amazon.co.uk → amazon; amazon.example.com → amazon
  const labels = root.split(".").filter(Boolean);
  return normalizeBrandToken(labels[0] || root);
}

function brandsAlign(a: string, b: string): boolean {
  if (!a || !b) return false;
  if (a === b) return true;
  if (a.length >= 4 && b.length >= 4 && (a.includes(b) || b.includes(a))) {
    return true;
  }
  return false;
}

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
  const rawDomain = email.includes("@")
    ? email.split("@").pop()!.toLowerCase()
    : "unknown";
  const domain = registrableDomain(rawDomain);
  const local = email.includes("@") ? email.split("@")[0]! : "";
  const brandFromDomain = domainBrandToken(domain);
  const brandFromName = normalizeBrandToken(
    displayName || local || "unknown",
  );

  let clusterBrand = brandFromName || brandFromDomain || "unknown";
  if (!SHARED_MAIL_HOSTS.has(domain)) {
    // Company ESP domains: merge Credit Karma + creditkarma.com + subdomains.
    if (
      brandsAlign(brandFromName, brandFromDomain) ||
      !displayName ||
      BULK_SENDER_RE.test(from || "") ||
      BULK_SENDER_RE.test(local)
    ) {
      clusterBrand = brandFromDomain || brandFromName || clusterBrand;
    }
  }

  const prettyName =
    displayName ||
    brandLabelFromToken(brandFromDomain || clusterBrand) ||
    email ||
    "(unknown)";

  // Master-row label: company domains use the brand (Google), not product lines.
  const groupDisplayName = !SHARED_MAIL_HOSTS.has(domain)
    ? preferBrandDisplayName(
        [displayName, prettyName].filter(Boolean),
        clusterBrand,
        domain,
      )
    : prettyName;

  return {
    displayName: groupDisplayName,
    email,
    domain,
    brandToken: clusterBrand,
    key: `${clusterBrand}|${domain}`,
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

/** Largest email count first; ties by readable name. */
export function compareByCountDescThenName(
  aCount: number,
  bCount: number,
  aName: string,
  bName: string,
): number {
  if (bCount !== aCount) return bCount - aCount;
  return aName.toLowerCase().localeCompare(bName.toLowerCase());
}

/**
 * Cluster messages into sender × subtype groups (API / progress shape).
 * Sample subjects: up to 3 unique subjects.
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
    } else {
      acc.displayName = preferBrandDisplayName(
        [acc.displayName, parsed.displayName],
        parsed.brandToken,
        parsed.domain || acc.domain,
      );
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
      const byCount = compareByCountDescThenName(
        a.count,
        b.count,
        a.displayName,
        b.displayName,
      );
      if (byCount !== 0) return byCount;
      const bySubtype = a.subtype.localeCompare(b.subtype);
      if (bySubtype !== 0) return bySubtype;
      return a.domain.localeCompare(b.domain);
    });
}

/** Progress-friendly counts for the Working bar. */
export function summarizeGroupCounts(groups: SenderGroup[]): {
  groupCount: number;
  senderCount: number;
  bySubtype: Partial<Record<SenderSubtype, number>>;
} {
  // keys are brand|domain|subtype — strip subtype for unique senders
  const senderKeys = new Set(
    groups.map((g) => {
      const parts = g.key.split("|");
      return parts.length >= 2 ? `${parts[0]}|${parts[1]}` : g.key;
    }),
  );
  const bySubtype: Partial<Record<SenderSubtype, number>> = {};
  for (const g of groups) {
    bySubtype[g.subtype] = (bySubtype[g.subtype] || 0) + g.count;
  }
  return {
    groupCount: groups.length,
    senderCount: senderKeys.size,
    bySubtype,
  };
}

/**
 * UI rollup: one collapsed row per sender (brand + registrable domain), with
 * subtype buckets nested underneath for expand. Brand rows and nested subtypes
 * sort by email count, largest first; ties by name.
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
  /** Higher = better bulk-cleanup candidate */
  cleanupScore: number;
  /** True when this is the synthetic occasional-senders bucket */
  isLowVolumeBucket?: boolean;
  subtypes: Array<{
    subtype: SenderSubtype;
    count: number;
    subjects: string[];
    messageIds: string[];
  }>;
};

export type RollupOptions = {
  /** Collapse count≤2 / low-score rows into one bucket (default true). */
  bucketLowVolume?: boolean;
  /** Minimum cleanup score to stay as a top-level row when count is ≤2. */
  lowVolumeScoreFloor?: number;
};

export function scoreCleanupCandidate(input: {
  count: number;
  hasListUnsubscribe: boolean;
  deleteCount: number;
  promoCount: number;
  bulkFrom?: boolean;
}): number {
  let score = 0;
  score += Math.min(input.count, 40) * 10;
  if (input.count >= 5) score += 35;
  if (input.count >= 10) score += 45;
  if (input.hasListUnsubscribe) score += 45;
  score += input.promoCount * 28;
  score += input.deleteCount * 22;
  if (input.bulkFrom) score += 15;
  // Deprioritize 1–2 email senders without marketing / delete signals.
  if (
    input.count <= 2 &&
    !input.hasListUnsubscribe &&
    input.promoCount === 0 &&
    input.deleteCount === 0
  ) {
    score -= 60;
  }
  return score;
}

export function rollupBySender(
  messages: GroupableMessage[],
  opts?: RollupOptions,
): SenderRollup[] {
  const bucketLowVolume = opts?.bucketLowVolume !== false;
  const lowVolumeScoreFloor = opts?.lowVolumeScoreFloor ?? 20;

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
    bulkFrom: boolean;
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
        bulkFrom: false,
        subtypes: new Map(),
      };
      map.set(senderKey, acc);
    } else {
      acc.displayName = preferBrandDisplayName(
        [acc.displayName, parsed.displayName],
        parsed.brandToken,
        parsed.domain || acc.domain,
      );
    }
    acc.messageIds.push(m.id);
    if (m.hasListUnsubscribe) acc.hasListUnsubscribe = true;
    if (!acc.listUnsubscribeUrl && m.listUnsubscribeUrl) {
      acc.listUnsubscribeUrl = m.listUnsubscribeUrl;
    }
    if (m.category === "Delete" || m.action === "delete") {
      acc.deleteCount += 1;
    }
    if (BULK_SENDER_RE.test(m.from || "")) acc.bulkFrom = true;
    let sub = acc.subtypes.get(subtype);
    if (!sub) {
      sub = { subtype, messageIds: [], subjects: [] };
      acc.subtypes.set(subtype, sub);
    }
    sub.messageIds.push(m.id);
    const subj = (m.subject || "(no subject)").trim();
    if (subj) sub.subjects.push(subj);
  }

  const toRollup = (acc: Acc): SenderRollup => {
    const subtypes = [...acc.subtypes.values()]
      .map((sub) => ({
        subtype: sub.subtype,
        count: sub.messageIds.length,
        subjects: sub.subjects,
        messageIds: sub.messageIds,
      }))
      .sort((a, b) =>
        compareByCountDescThenName(a.count, b.count, a.subtype, b.subtype),
      );
    const promoCount =
      subtypes.find((s) => s.subtype === "Promo/Marketing")?.count ?? 0;
    const cleanupScore = scoreCleanupCandidate({
      count: acc.messageIds.length,
      hasListUnsubscribe: acc.hasListUnsubscribe,
      deleteCount: acc.deleteCount,
      promoCount,
      bulkFrom: acc.bulkFrom,
    });
    return {
      key: acc.key,
      displayName: acc.displayName,
      domain: acc.domain,
      count: acc.messageIds.length,
      messageIds: acc.messageIds,
      hasListUnsubscribe: acc.hasListUnsubscribe,
      listUnsubscribeUrl: acc.listUnsubscribeUrl,
      deleteCount: acc.deleteCount,
      cleanupScore,
      subtypes,
    };
  };

  const rollups = [...map.values()].map(toRollup);

  const featured: SenderRollup[] = [];
  const low: SenderRollup[] = [];
  for (const r of rollups) {
    const isOccasionalNoise =
      bucketLowVolume &&
      r.count <= 2 &&
      r.cleanupScore < lowVolumeScoreFloor;
    if (isOccasionalNoise) low.push(r);
    else featured.push(r);
  }

  featured.sort((a, b) =>
    compareByCountDescThenName(a.count, b.count, a.displayName, b.displayName),
  );

  if (low.length === 0) return featured;

  // One collapsed bucket at the bottom for leftover 1–2 email senders.
  const bucketSubjects: string[] = [];
  const bucketIds: string[] = [];
  let bucketUnsub = false;
  let bucketUnsubUrl: string | null = null;
  let bucketDelete = 0;
  for (const r of low) {
    bucketIds.push(...r.messageIds);
    bucketDelete += r.deleteCount;
    if (r.hasListUnsubscribe) bucketUnsub = true;
    if (!bucketUnsubUrl && r.listUnsubscribeUrl) {
      bucketUnsubUrl = r.listUnsubscribeUrl;
    }
    for (const s of r.subtypes) {
      for (const subj of s.subjects) {
        if (bucketSubjects.length < 8) {
          bucketSubjects.push(`${r.displayName}: ${subj}`);
        }
      }
    }
  }
  featured.push({
    key: LOW_VOLUME_BUCKET_KEY,
    displayName: LOW_VOLUME_BUCKET_LABEL,
    domain: "",
    count: bucketIds.length,
    messageIds: bucketIds,
    hasListUnsubscribe: bucketUnsub,
    listUnsubscribeUrl: bucketUnsubUrl,
    deleteCount: bucketDelete,
    cleanupScore: -1000,
    isLowVolumeBucket: true,
    subtypes: [
      {
        subtype: "Other",
        count: bucketIds.length,
        subjects: bucketSubjects,
        messageIds: bucketIds,
      },
    ],
  });

  return featured;
}
