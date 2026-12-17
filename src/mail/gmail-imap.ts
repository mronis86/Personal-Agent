import { ImapFlow } from "imapflow";
import type { AppConfig } from "../config.js";
import { log } from "../logger.js";
import {
  normalizeRequestedGmailTabs,
  tabToGmrawCategory,
} from "./categories.js";
import {
  extractListUnsubscribeUrl,
  gmailTabFromLabels,
  parseListUnsubscribeHeader,
} from "./gmail-labels.js";
import {
  aggregateTabStats,
  normalizeLookbackDays,
  searchCountIsApproximate,
} from "./mailbox-stats.js";
import type {
  GmailConnectionTestResult,
  GmailTab,
  ListInboxInput,
  ListMessagesResult,
  MailScope,
  MailboxProvider,
  MailboxStatsInput,
  MailboxStatsResult,
  MailboxTabStat,
  MessageDetail,
  MessageSummary,
  TrashMoveResult,
} from "./types.js";

export {
  aggregateTabStats,
  normalizeLookbackDays,
  searchCountIsApproximate,
} from "./mailbox-stats.js";
function sleep(ms: number) {
  return new Promise((r) => setTimeout(r, ms));
}

/**
 * How many UIDs to pull per Gmail category search.
 * Single-tab (primary/…): honors fetch limit up to 500 (Sender Search default 200).
 * Classic All-tabs (no explicit tabs): uses MAIL_PER_TAB_LIMIT (max 100).
 * Explicit multi-select tabs: uses fetch limit per tab (max 500).
 */
export function resolveLivePerTabFetchLimit(opts: {
  scope: MailScope;
  tabs?: GmailTab[];
  limit?: number;
  perTabLimit?: number;
  mailFetchLimit: number;
  mailPerTabLimit: number;
}): number {
  const explicitCount = opts.tabs?.length ?? 0;
  const classicAll = opts.scope === "all" && explicitCount === 0;
  const requested =
    opts.perTabLimit ??
    (classicAll
      ? opts.mailPerTabLimit
      : opts.limit ?? opts.mailFetchLimit);
  const ceiling = classicAll ? 100 : 500;
  return Math.min(ceiling, Math.max(1, Number(requested) || 1));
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

/**
 * Days lookback applies to the *first* batch window only. Load more / append
 * pages walk older mail with a UID ceiling (or exclude-board fill) and must
 * not re-clamp to Days.
 */
export function isAppendPage(input: {
  offset?: number;
  beforeUid?: number;
  excludeUids?: Iterable<number>;
}): boolean {
  const offset = Math.max(0, Number(input.offset) || 0);
  const beforeUid =
    input.beforeUid != null && Number(input.beforeUid) > 1
      ? Math.floor(Number(input.beforeUid))
      : undefined;
  let excludeCount = 0;
  if (input.excludeUids) {
    for (const u of input.excludeUids) {
      if (Number(u) > 0) {
        excludeCount += 1;
        break;
      }
    }
  }
  return offset > 0 || beforeUid != null || excludeCount > 0;
}

/** Parse gmail-uid-N message ids into numeric UIDs. */
export function messageIdsToUids(ids: Iterable<string>): number[] {
  const out: number[] = [];
  for (const id of ids) {
    const m = /^gmail-uid-(\d+)$/.exec(String(id || ""));
    if (!m) continue;
    const uid = Number(m[1]);
    if (Number.isFinite(uid) && uid > 0) out.push(uid);
  }
  return out;
}

/** Build Gmail X-GM-RAW query for a tab; omit newer_than when lookback is null. */
export function buildTabSearchGmraw(opts: {
  tab: GmailTab;
  /** When null/undefined/≤0, no date window (Load more past first page). */
  lookbackDays?: number | null;
  query?: string;
  /** Restrict to unread (is:unread) for cleanup-focused counts/fetches. */
  unreadOnly?: boolean;
}): string {
  const parts: string[] = [];
  const days = opts.lookbackDays;
  if (days != null && Number(days) > 0) {
    parts.push(`newer_than:${Math.floor(Number(days))}d`);
  }
  parts.push("in:inbox", tabToGmrawCategory(opts.tab));
  if (opts.unreadOnly) parts.push("is:unread");
  if (opts.query?.trim()) parts.push(`(${opts.query.trim()})`);
  return parts.join(" ");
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
 * Newest-first page of UIDs. `offset` skips that many newest before taking
 * `limit` (so offset=200, limit=200 loads the next older batch of 200).
 */
export function pageUidsAscending(
  uidsAsc: number[],
  limit: number,
  offset: number,
): number[] {
  const lim = Math.max(1, limit);
  const off = Math.max(0, offset);
  if (!uidsAsc.length) return [];
  const window = uidsAsc.slice(-(lim + off));
  if (off === 0) return window.slice(-lim);
  const end = Math.max(0, window.length - off);
  return window.slice(Math.max(0, end - lim), end);
}

/**
 * Collect enough matching UIDs for offset+limit by walking descending UID
 * ceilings. Gmail X-GM-RAW SEARCH often returns only a newest partial set; a
 * single search + count offset then falsely looks exhausted after one page.
 *
 * `excludeUids` skips UIDs already on the board so the batch fills with newest
 * matching mail not yet pulled (new arrivals first), then older continuum.
 *
 * When a SEARCH round returns only UIDs filtered by beforeUid/ceiling/exclude,
 * advance the ceiling and keep walking — do not treat that as mailbox end.
 */
export async function collectUidsForPage(opts: {
  limit: number;
  offset?: number;
  /** Exclusive upper bound — only UIDs strictly below this (Load more cursor). */
  beforeUid?: number;
  /** Skip these UIDs (already on the board). */
  excludeUids?: Iterable<number>;
  maxRounds?: number;
  searchRound: (uidCeiling: number | undefined) => Promise<number[]>;
}): Promise<{ uids: number[]; pageFull: boolean }> {
  const limit = Math.max(1, Number(opts.limit) || 1);
  const offset = Math.max(0, Number(opts.offset) || 0);
  const need = offset + limit;
  const beforeUid =
    opts.beforeUid != null && Number(opts.beforeUid) > 1
      ? Math.floor(Number(opts.beforeUid))
      : undefined;
  const exclude = new Set<number>();
  if (opts.excludeUids) {
    for (const raw of opts.excludeUids) {
      const u = Number(raw);
      if (Number.isFinite(u) && u > 0) exclude.add(Math.floor(u));
    }
  }

  let ceiling: number | undefined =
    beforeUid != null ? beforeUid - 1 : undefined;
  const seen = new Set<number>();
  const collected: number[] = [];
  const maxRounds = Math.max(1, opts.maxRounds ?? 64);
  let prevFingerprint = "";

  for (let round = 0; round < maxRounds; round++) {
    const foundRaw = await opts.searchRound(ceiling);
    const found = (foundRaw || [])
      .map(Number)
      .filter((u) => Number.isFinite(u) && u > 0)
      .sort((a, b) => a - b);

    if (!found.length) break;

    const fingerprint = `${found[0]}:${found[found.length - 1]}:${found.length}`;
    let added = 0;
    for (const u of found) {
      if (beforeUid != null && u >= beforeUid) continue;
      if (ceiling != null && u > ceiling) continue;
      if (exclude.has(u)) continue;
      if (seen.has(u)) continue;
      seen.add(u);
      collected.push(u);
      added += 1;
    }
    collected.sort((a, b) => a - b);

    if (collected.length >= need) break;

    const minFound = found[0]!;
    if (minFound <= 1) break;

    // SEARCH ignored the ceiling / returned the same newest window again, or
    // every UID was filtered (beforeUid / exclude). Lower the ceiling below
    // this window and continue — do not false-exhaust.
    let nextCeiling = minFound - 1;
    if (added === 0 || fingerprint === prevFingerprint) {
      if (ceiling !== undefined && nextCeiling >= ceiling) {
        // Force past the stagnant window even when min does not drop.
        nextCeiling = ceiling - 1;
      }
      if (nextCeiling < 1) break;
      if (ceiling !== undefined && nextCeiling >= ceiling) break;
      ceiling = nextCeiling;
      prevFingerprint = fingerprint;
      continue;
    }

    if (ceiling !== undefined && nextCeiling >= ceiling) break;
    ceiling = nextCeiling;
    prevFingerprint = fingerprint;
  }

  const uids = pageUidsAscending(collected, limit, offset);
  return { uids, pageFull: uids.length >= limit };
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
    return input.scope ?? config.MAIL_SCOPE ?? "primary";
  }

  function resolveLookbackDays(input: ListInboxInput): number | null {
    // Explicit null/0 from the client = all-time (no newer_than).
    // Omitted → config default (Keep/Delete first-window).
    return normalizeLookbackDays(
      input.lookbackDays,
      input.lookbackDays === undefined ? config.MAIL_LOOKBACK_DAYS ?? 14 : undefined,
    );
  }

  function resolveStatsTabs(input?: MailboxStatsInput): GmailTab[] {
    const explicit = normalizeRequestedGmailTabs(input?.tabs);
    if (explicit.length) return explicit;
    return tabsForScope(input?.scope ?? config.MAIL_SCOPE ?? "primary");
  }

  async function countGmrawMatches(
    client: ImapFlow,
    gmraw: string,
  ): Promise<{ count: number; approximate: boolean }> {
    try {
      const found = await client.search({ gmraw }, { uid: true });
      const count = (found || []).length;
      return { count, approximate: searchCountIsApproximate(count) };
    } catch (err) {
      log.warn("X-GM-RAW count search failed", {
        gmraw,
        error: String(err),
      });
      return { count: 0, approximate: true };
    }
  }

  function tabsForScope(scope: MailScope): GmailTab[] {
    if (scope === "all") {
      return ["Primary", "Promotions", "Social", "Updates"];
    }
    const map: Record<Exclude<MailScope, "all">, GmailTab> = {
      primary: "Primary",
      promotions: "Promotions",
      social: "Social",
      updates: "Updates",
      forums: "Forums",
    };
    return [map[scope]];
  }

  function resolveTabs(input: ListInboxInput): GmailTab[] {
    const explicit = normalizeRequestedGmailTabs(input.tabs);
    if (explicit.length) return explicit;
    return tabsForScope(resolveScope(input));
  }

  async function searchMatchingUids(
    client: ImapFlow,
    tab: GmailTab,
    /** null = no date window (append / Load more past the opening Days batch). */
    lookbackDays: number | null,
    query: string | undefined,
    uidCeiling: number | undefined,
  ): Promise<number[]> {
    const applyLookback = lookbackDays != null && lookbackDays > 0;
    const gmraw = buildTabSearchGmraw({
      tab,
      lookbackDays: applyLookback ? lookbackDays : null,
      query,
    });
    try {
      const criteria: Record<string, unknown> = { gmraw };
      if (uidCeiling != null && uidCeiling >= 1) {
        criteria.uid = `1:${uidCeiling}`;
      }
      const found = await client.search(criteria, { uid: true });
      return (found || []).map(Number).sort((a, b) => a - b);
    } catch (err) {
      log.warn("X-GM-RAW tab search failed; falling back without gmraw", {
        tab,
        applyLookback,
        error: String(err),
      });
      const criteria: Record<string, unknown> = {};
      if (applyLookback) {
        criteria.since = lookbackSince(lookbackDays!);
      } else if (uidCeiling == null || uidCeiling < 1) {
        criteria.all = true;
      }
      if (uidCeiling != null && uidCeiling >= 1) {
        criteria.uid = `1:${uidCeiling}`;
      }
      const found = await client.search(criteria, { uid: true });
      return (found || []).map(Number).sort((a, b) => a - b);
    }
  }

  async function searchTabUids(
    client: ImapFlow,
    tab: GmailTab,
    lookbackDays: number | null,
    limit: number,
    query?: string,
    offset = 0,
    beforeUid?: number,
    excludeUids?: number[],
  ): Promise<{ uids: number[]; pageFull: boolean }> {
    const exclude = (excludeUids || [])
      .map(Number)
      .filter((u) => Number.isFinite(u) && u > 0);
    // Exclude-board mode: newest not-on-board first (new arrivals), then older.
    // Do not also clamp with beforeUid — that would skip new arrivals above the
    // prior page min.
    const useExclude = exclude.length > 0;
    const useBefore = !useExclude && beforeUid != null && beforeUid > 1;
    return collectUidsForPage({
      limit,
      offset: useBefore || useExclude ? 0 : offset,
      beforeUid: useBefore ? beforeUid : undefined,
      excludeUids: useExclude ? exclude : undefined,
      searchRound: (uidCeiling) =>
        searchMatchingUids(client, tab, lookbackDays, query, uidCeiling),
    });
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
    forcedTab?: GmailTab | null,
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
    const listUnsubRaw = headers.get("list-unsubscribe");
    const hasListUnsubscribe = parseListUnsubscribeHeader(listUnsubRaw);
    const listUnsubscribeUrl = extractListUnsubscribeUrl(listUnsubRaw);
    const gmailTab = forcedTab ?? gmailTabFromLabels(labels) ?? null;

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
      listUnsubscribeUrl,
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
        let inboxCount = 0;
        let inboxUnread: number | undefined;
        try {
          const st = await client.status("INBOX", {
            messages: true,
            unseen: true,
          });
          inboxCount = Number(st?.messages ?? 0) || 0;
          if (st?.unseen != null) inboxUnread = Number(st.unseen) || 0;
        } catch {
          const lock = await client.getMailboxLock("INBOX", { readOnly: true });
          try {
            const box = client.mailbox;
            inboxCount =
              box && typeof box === "object" ? Number(box.exists ?? 0) : 0;
          } finally {
            lock.release();
          }
        }
        return {
          ok: true,
          inboxCount,
          inboxUnread,
          trashPath,
          host: config.GMAIL_HOST,
          user: config.GMAIL_USER,
        };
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

    async getMailboxStats(
      input?: MailboxStatsInput,
    ): Promise<MailboxStatsResult> {
      if (!config.GMAIL_USER || !config.GMAIL_APP_PASSWORD) {
        return {
          ok: false,
          tabs: [],
          selectedTotal: 0,
          selectedUnread: 0,
          approximate: true,
          error: "Gmail IMAP is not configured.",
          source: "imap",
        };
      }
      const tabs = resolveStatsTabs(input);
      try {
        return await withInboxReadOnly(async (client) => {
          let inboxTotal: number | undefined;
          let inboxUnread: number | undefined;
          try {
            const st = await client.status("INBOX", {
              messages: true,
              unseen: true,
            });
            inboxTotal = Number(st?.messages ?? 0) || 0;
            inboxUnread = Number(st?.unseen ?? 0) || 0;
          } catch (err) {
            log.warn("IMAP STATUS INBOX failed; continuing with tab SEARCH", {
              error: String(err),
            });
            const box = client.mailbox;
            if (box && typeof box === "object") {
              inboxTotal = Number(box.exists ?? 0) || 0;
            }
          }

          const tabStats: MailboxTabStat[] = [];
          for (const tab of tabs) {
            const totalQ = buildTabSearchGmraw({
              tab,
              lookbackDays: null,
            });
            const unreadQ = buildTabSearchGmraw({
              tab,
              lookbackDays: null,
              unreadOnly: true,
            });
            const totalRes = await countGmrawMatches(client, totalQ);
            const unreadRes = await countGmrawMatches(client, unreadQ);
            // X-GM-RAW SEARCH counts are never guaranteed exact (truncation).
            tabStats.push({
              tab,
              total: totalRes.count,
              unread: unreadRes.count,
              approximate: true,
            });
          }

          const agg = aggregateTabStats(tabStats);
          return {
            ok: true,
            inboxTotal,
            inboxUnread,
            tabs: tabStats,
            selectedTotal: agg.selectedTotal,
            selectedUnread: agg.selectedUnread,
            approximate: true,
            note:
              "Tab totals/unreads come from Gmail X-GM-RAW SEARCH and may be truncated; INBOX STATUS counts are more reliable for the whole mailbox.",
            source: "imap",
          };
        });
      } catch (err) {
        const classified = classifyImapError(err);
        return {
          ok: false,
          tabs: [],
          selectedTotal: 0,
          selectedUnread: 0,
          approximate: true,
          error: classified.error,
          source: "imap",
        };
      }
    },

    async listMessages(input: ListInboxInput): Promise<ListMessagesResult> {
      const scope = resolveScope(input);
      const lookbackDays = resolveLookbackDays(input);
      const tabs = resolveTabs(input);
      // Single-tab triage / Sender Search honors MAIL_FETCH_LIMIT (default 200,
      // max 500). Do NOT hard-cap at 50 — that leftover clamp made live fetches
      // look stuck at 50 even when the UI Limit field said 200.
      // Classic All-tabs still uses MAIL_PER_TAB_LIMIT (max 100) per category.
      // Explicit multi-select tabs use the fetch limit per selected tab.
      const perTabLimit = resolveLivePerTabFetchLimit({
        scope,
        tabs,
        limit: input.limit,
        perTabLimit: input.perTabLimit,
        mailFetchLimit: config.MAIL_FETCH_LIMIT,
        mailPerTabLimit: config.MAIL_PER_TAB_LIMIT,
      });

      const offset = Math.max(0, Number(input.offset) || 0);
      const beforeUid =
        input.beforeUid != null && Number(input.beforeUid) > 1
          ? Math.floor(Number(input.beforeUid))
          : undefined;
      const excludeUids = (input.excludeUids || [])
        .map(Number)
        .filter((u) => Number.isFinite(u) && u > 0);
      // Opening page: Days + limit. Append pages: UID walk / exclude-board (no newer_than).
      const usedLookback =
        !isAppendPage({ offset, beforeUid, excludeUids }) &&
        lookbackDays != null &&
        lookbackDays > 0;
      const effectiveLookback = usedLookback ? lookbackDays : null;

      return withInboxReadOnly(async (client) => {
        const uidTab = new Map<number, GmailTab>();
        let anyPageFull = false;
        for (const tab of tabs) {
          const { uids, pageFull } = await searchTabUids(
            client,
            tab,
            effectiveLookback,
            perTabLimit,
            input.query,
            offset,
            beforeUid,
            excludeUids.length ? excludeUids : undefined,
          );
          if (pageFull) anyPageFull = true;
          for (const uid of uids) {
            // First tab wins if a message somehow matches multiple searches.
            if (!uidTab.has(uid)) uidTab.set(uid, tab);
          }
        }

        const allUids = [...uidTab.keys()].sort((a, b) => a - b);
        if (!allUids.length) {
          return {
            messages: [],
            pageFull: false,
            usedLookback,
          };
        }

        const out: MessageSummary[] = [];
        for await (const msg of client.fetch(
          allUids.join(","),
          {
            uid: true,
            flags: true,
            envelope: true,
            labels: true,
            headers: ["list-unsubscribe"],
          },
          { uid: true },
        )) {
          const uid = Number(msg.uid);
          const forced = uidTab.get(uid);
          const summary = toSummary(msg, input, forced);
          if (summary) {
            // Prefer labels when present; keep search tab as fallback.
            if (!summary.gmailTab && forced) summary.gmailTab = forced;
            if (forced && !summary.gmailTab) summary.gmailTab = forced;
            if (forced && summary.gmailTab !== forced) {
              // Trust X-GM-RAW search bucket when labels disagree / missing.
              summary.gmailTab = forced;
            }
            out.push(summary);
          }
          if (config.MAIL_FETCH_DELAY_MS > 0) {
            await sleep(config.MAIL_FETCH_DELAY_MS);
          }
        }
        out.sort((a, b) => (a.receivedAt < b.receivedAt ? 1 : -1));
        // Single-tab: pageFull from SEARCH. Multi-tab: any tab that filled.
        // Also treat a full combined page as full when only one tab was queried.
        const pageFull =
          anyPageFull ||
          (tabs.length <= 1 && out.length >= perTabLimit);
        return { messages: out, pageFull, usedLookback };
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
