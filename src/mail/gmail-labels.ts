import type { GmailTab } from "./types.js";

/** Map Gmail IMAP / X-GM-LABELS values onto a human tab name. */
export function gmailTabFromLabels(labels: string[]): GmailTab | null {
  const upper = labels.map((l) => l.toUpperCase().replace(/^\\/, ""));
  if (upper.some((l) => l.includes("CATEGORY_PROMOTIONS") || l === "PROMOTIONS"))
    return "Promotions";
  if (upper.some((l) => l.includes("CATEGORY_SOCIAL") || l === "SOCIAL"))
    return "Social";
  if (upper.some((l) => l.includes("CATEGORY_UPDATES") || l === "UPDATES"))
    return "Updates";
  if (upper.some((l) => l.includes("CATEGORY_FORUMS") || l === "FORUMS"))
    return "Forums";
  if (
    upper.some(
      (l) =>
        l.includes("CATEGORY_PERSONAL") ||
        l.includes("CATEGORY_PRIMARY") ||
        l === "PERSONAL" ||
        l === "PRIMARY",
    )
  ) {
    return "Primary";
  }
  // Bare INBOX without a CATEGORY_* label is ambiguous — leave tab unset.
  return null;
}

/** Prefer short display labels for card badges. */
export function displayGmailLabels(
  labels: string[],
  tab: GmailTab | null | undefined,
): string[] {
  const out: string[] = [];
  if (tab) out.push(tab);
  for (const raw of labels) {
    const u = raw.toUpperCase();
    if (u === "INBOX" || u === "UNREAD" || u === "\\SEEN") continue;
    if (u.includes("CATEGORY_")) continue;
    if (tab && raw.toLowerCase() === tab.toLowerCase()) continue;
    if (!out.includes(raw)) out.push(raw);
  }
  return out.slice(0, 4);
}

export function parseListUnsubscribeHeader(
  headerValue: string | Buffer | string[] | undefined | null,
): boolean {
  if (!headerValue) return false;
  const text = Array.isArray(headerValue)
    ? headerValue.join(" ")
    : Buffer.isBuffer(headerValue)
      ? headerValue.toString("utf8")
      : String(headerValue);
  return /https?:|mailto:|<|>/i.test(text);
}

/** Prefer the first http(s) URL in List-Unsubscribe (never auto-POST). */
export function extractListUnsubscribeUrl(
  headerValue: string | Buffer | string[] | undefined | null,
): string | null {
  if (!headerValue) return null;
  const text = Array.isArray(headerValue)
    ? headerValue.join(" ")
    : Buffer.isBuffer(headerValue)
      ? headerValue.toString("utf8")
      : String(headerValue);
  const angle = /<(https?:[^>]+)>/i.exec(text);
  if (angle?.[1]) return angle[1].trim();
  const bare = /(https?:\/\/[^\s,>]+)/i.exec(text);
  return bare?.[1]?.trim() ?? null;
}
