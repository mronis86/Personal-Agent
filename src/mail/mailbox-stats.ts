import type { MailboxTabStat } from "./types.js";

/**
 * Normalize lookback for IMAP: positive days = first-window filter;
 * null / ≤0 / NaN = no day clamp (all-time).
 */
export function normalizeLookbackDays(
  lookbackDays: number | null | undefined,
  fallbackWhenOmitted?: number,
): number | null {
  if (lookbackDays === undefined) {
    if (fallbackWhenOmitted == null) return null;
    const fb = Number(fallbackWhenOmitted);
    if (!Number.isFinite(fb) || fb <= 0) return null;
    return Math.min(365, Math.max(1, Math.floor(fb)));
  }
  if (lookbackDays == null) return null;
  const n = Number(lookbackDays);
  if (!Number.isFinite(n) || n <= 0) return null;
  return Math.min(365, Math.floor(n));
}

/** Sum selected tab stats; mark aggregate approximate when any tab is. */
export function aggregateTabStats(tabs: MailboxTabStat[]): {
  selectedTotal: number;
  selectedUnread: number;
  approximate: boolean;
} {
  let selectedTotal = 0;
  let selectedUnread = 0;
  let approximate = false;
  for (const t of tabs) {
    selectedTotal += Math.max(0, Number(t.total) || 0);
    selectedUnread += Math.max(0, Number(t.unread) || 0);
    if (t.approximate) approximate = true;
  }
  return { selectedTotal, selectedUnread, approximate };
}

/**
 * Gmail X-GM-RAW SEARCH often returns a truncated newest window. Treat large
 * counts as approximate so the UI can show ≈ honestly.
 */
export function searchCountIsApproximate(count: number): boolean {
  const n = Math.max(0, Number(count) || 0);
  // Empirically Gmail SEARCH partial windows often land near a few hundred.
  return n >= 250;
}
