import type { AppConfig } from "../config.js";
import { resolveMailFetchLimit } from "../config.js";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import {
  FIXTURE_SET_VERSION,
  FIXTURES,
  heuristicCleanup,
} from "../mail/fixtures.js";
import {
  BUILTIN_BOARD_CATEGORIES,
  createCategoryStore,
  normalizeRequestedGmailTabs,
} from "../mail/categories.js";
import { displayGmailLabels } from "../mail/gmail-labels.js";
import {
  classifySubtype,
  clusterBySender,
  summarizeGroupCounts,
  type SenderGroup,
  type SenderSubtype,
} from "../mail/sender-groups.js";
import { messageIdsToUids } from "../mail/gmail-imap.js";
import type { MailServices } from "../mail/index.js";
import type {
  CleanupSuggestion,
  GmailTab,
  MailScope,
  MailboxId,
  MessageSummary,
} from "../mail/types.js";
import type { LlmClient } from "../llm/client.js";
import { log } from "../logger.js";
import { runTool, type ToolDefinition } from "./tools.js";

/** Built-in kanban categories inside a Gmail tab (+ custom ids later). */
export type TriageCardCategory =
  | "Personal"
  | "Receipts"
  | "Updates"
  | "Other"
  | "Delete"
  | (string & {});

export type TriageCardAction = CleanupSuggestion["action"];

export type TriageCard = {
  messageId: string;
  from: string;
  subject: string;
  summary: string;
  category: TriageCardCategory;
  action: TriageCardAction;
  important: boolean;
  deleteReason?: string;
  deleteConfidence?: number;
  /** Top classification signals for the card "Why" line */
  whySignals?: string[];
  gmailTab?: string | null;
  gmailLabels?: string[];
  hasListUnsubscribe?: boolean;
  listUnsubscribeUrl?: string | null;
  /** Deterministic sender subtype for Sender Search grouping */
  senderSubtype?: SenderSubtype;
  unread?: boolean;
  receivedAt?: string;
};

/** Structured progress for the dashboard Working bar / kanban streaming. */
export type ProgressUpdate = {
  label: string;
  phase: "fetch" | "classify" | "summarize" | "save" | "done" | "error" | "think";
  current: number;
  total: number;
  /** 0–100 */
  percent: number;
  /** Rough remaining seconds, when estimable */
  etaSeconds?: number | null;
  /** Incremental cards for the board (classify/summarize) */
  cards?: TriageCard[];
  /** Sender-group counts after heuristic classify */
  groupCount?: number;
  senderCount?: number;
};

export type ProgressFn = (update: ProgressUpdate | string) => void;

export type ChatResult = {
  reply: string;
  cards?: TriageCard[];
  boardUpdated?: boolean;
  headline?: string;
};

export type TriageResult = {
  mailbox: MailboxId;
  headline: string;
  categories: Record<string, string[]>;
  suggestions: CleanupSuggestion[];
  narrative: string;
  messages: MessageSummary[];
  source: string;
  cards: TriageCard[];
  /** Messages on the board after this run (accumulated when continue-loading). */
  fetchedCount: number;
  /** Messages pulled in this batch only (before accumulate merge). */
  batchFetched?: number;
  /** Next offset for "Load more" (newest-first paging). */
  nextOffset?: number;
  /**
   * Exclusive UID cursor for the next live IMAP page (min UID of this batch).
   * Prefer this over count `offset` so truncated SEARCH cannot false-exhaust.
   */
  nextBeforeUid?: number;
  /** True when this batch filled the requested limit (more may remain). */
  hasMore?: boolean;
  groups?: SenderGroup[];
  usedFallback?: boolean;
  scope?: MailScope;
  /** Explicit tabs when Sender Search multi-select drove the fetch. */
  tabs?: GmailTab[];
  tabCounts?: Partial<Record<GmailTab, number>>;
  categoryModel?: ReturnType<
    ReturnType<typeof createCategoryStore>["getModel"]
  >;
};

/**
 * Whether the IMAP/fixture page was full — use the pre-suppress listed set so
 * mid-session Trash does not flip hasMore to false and hide Load more.
 * Multi-tab: any single tab that filled `pageLimit` means more may remain.
 *
 * Opening Days lookback never means mailbox end — Load more drops Days and
 * walks older. Prefer explicit `pageFull` from the IMAP UID collector when set.
 */
export function computeBatchHasMore(opts: {
  listedMessages: Array<{ gmailTab?: GmailTab | string | null }>;
  pageLimit: number;
  multiTab: boolean;
  /** IMAP collector filled the requested page after exclude/ceiling walk. */
  pageFull?: boolean;
  /** Days was applied on this opening page — older mail may still exist. */
  usedOpeningLookback?: boolean;
}): boolean {
  if (opts.pageFull === true) return true;
  // Short opening Days window must not hide Load more while thousands remain.
  if (opts.usedOpeningLookback) return true;
  const pageLimit = Math.max(1, Number(opts.pageLimit) || 1);
  const listed = opts.listedMessages || [];
  if (!listed.length) return false;
  if (!opts.multiTab) return listed.length >= pageLimit;
  const counts = new Map<string, number>();
  for (const m of listed) {
    const tab = String(m.gmailTab || "_");
    counts.set(tab, (counts.get(tab) || 0) + 1);
  }
  for (const n of counts.values()) {
    if (n >= pageLimit) return true;
  }
  return false;
}

const TRIAGE_SYSTEM = [
  "You summarize personal email. Read-only.",
  "Output exactly two sections, in this order:",
  "NARRATIVE:",
  "HEADLINE: <one short line>",
  "CATEGORIES:",
  "- Personal: ...",
  "- Receipts: ...",
  "- Updates: ...",
  "- Other: ...",
  "- Suggested delete: ...",
  "CLEANUP (suggestions only):",
  "- ...",
  "Rules: short bullets, no fluff. Never claim you already deleted/archived.",
  "CARD_SUMMARIES:",
  "- <messageId>: <one short summary for that message>",
  "No markdown code fences.",
].join("\n");

const DELETE_CONFIDENCE_MIN = 0.8;

function emptyBoardCategories(
  columnIds: string[] = [...BUILTIN_BOARD_CATEGORIES],
): Record<string, string[]> {
  const cats: Record<string, string[]> = {};
  for (const key of columnIds) cats[key] = [];
  return cats;
}

function tabCountsFromCards(
  cards: { gmailTab?: string | null }[],
): Partial<Record<GmailTab, number>> {
  const counts: Partial<Record<GmailTab, number>> = {};
  for (const c of cards) {
    const tab = (c.gmailTab || "Primary") as GmailTab;
    counts[tab] = (counts[tab] || 0) + 1;
  }
  return counts;
}

const BULK_OR_MARKETING_FROM_RE =
  /(noreply|no-reply|no_reply|donotreply|do-not-reply|newsletter|digest|notify|notifications?|marketing|promo|offers?|info@|information@|hello@|hi@|team@|news@|mailer|updates@|sales@|billing@|support@)/i;

function looksLikePersonSender(from: string): boolean {
  return (
    /<[a-z0-9._%+-]+@/i.test(from) && !BULK_OR_MARKETING_FROM_RE.test(from)
  );
}

function categorizeMessage(message: MessageSummary): TriageCardCategory {
  const labels = message.labels.map((l) => l.toUpperCase());
  const tab = message.gmailTab;
  const blob = `${message.subject} ${message.snippet}`;
  const promoLanguage =
    /(sale|% off|\$\d+|last hours?|last chance|shop now|free shipping|deal|flash|coupon)/i.test(
      blob,
    );
  // Board categories are AI/user dimensions *inside* a Gmail tab — not Gmail tabs.
  // Gmail Primary is CATEGORY_PERSONAL in X-GM-LABELS — treat that as tab hint only.
  if (labels.some((l) => l.includes("PURCHASE"))) return "Receipts";
  // Marketing/bulk mail (even in Primary) is NOT personal.
  if (
    message.hasListUnsubscribe &&
    (promoLanguage || BULK_OR_MARKETING_FROM_RE.test(message.from))
  ) {
    return "Other";
  }
  if (promoLanguage && BULK_OR_MARKETING_FROM_RE.test(message.from)) {
    return "Other";
  }
  if (tab === "Primary" || labels.some((l) => l.includes("CATEGORY_PERSONAL"))) {
    if (message.unread && looksLikePersonSender(message.from)) {
      return "Personal";
    }
    return "Other";
  }
  if (
    tab === "Updates" ||
    tab === "Forums" ||
    labels.some((l) => l.includes("UPDATE"))
  ) {
    return "Updates";
  }
  // Promotions / Social: non-delete mail stays in Other for the bulk-review view.
  return "Other";
}

function compactCatalog(categories: Record<string, string[]>): string {
  return Object.entries(categories)
    .filter(([, items]) => items.length)
    .map(
      ([name, items]) =>
        `${name}:\n${items
          .slice(0, 8)
          .map((i) => `- ${i}`)
          .join("\n")}`,
    )
    .join("\n");
}

function fallbackNarrative(
  headline: string,
  categories: Record<string, string[]>,
  suggestions: CleanupSuggestion[],
): string {
  const cats = compactCatalog(categories);
  const tips = suggestions
    .slice(0, 8)
    .map((s) => `- ${s.action}: ${s.reason}`)
    .join("\n");
  return [
    `HEADLINE: ${headline}`,
    "CATEGORIES:",
    cats || "- Other: (none)",
    "CLEANUP (suggestions only):",
    tips || "- keep: nothing urgent",
    "",
    "(Generated without the local model — start Ollama or wait for a pull.)",
  ].join("\n");
}

export function createTriageTools(
  mail: MailServices,
  config: AppConfig,
  llm: LlmClient,
) {
  const categoryStore = createCategoryStore(config);
  type FeedbackVote = "up" | "down";

  function emit(
    onStage: ProgressFn | undefined,
    update: ProgressUpdate | string,
  ) {
    onStage?.(update);
  }

  function sleep(ms: number) {
    return new Promise((r) => setTimeout(r, ms));
  }

  type FeedbackEntry = {
    id: string;
    createdAt: number;
    messageId: string;
    sender: string;
    originalCategory: TriageCardCategory;
    originalAction: TriageCardAction;
    correctedCategory: TriageCardCategory;
    correctedAction: TriageCardAction;
    important: boolean;
    vote: FeedbackVote;
  };

  type SenderOverride = {
    category: TriageCardCategory;
    action: TriageCardAction;
    important: boolean;
    count: number;
  };

  const feedbackPath = join(config.stateDir, "feedback.json");
  const auditPath = join(config.stateDir, "audit.jsonl");
  let writeQueue: Promise<void> = Promise.resolve();

  function normalizeSender(sender: string): string {
    const s = sender.trim().toLowerCase();
    const m = /<([^>]+)>/.exec(s);
    return (m?.[1] ?? s).trim();
  }

  /** Latest trash wins; restore clears. Includes dry-run so simulated deletes stay off the board. */
  function readSuppressedTrashIds(): Set<string> {
    const suppressed = new Set<string>();
    if (!existsSync(auditPath)) return suppressed;
    try {
      const lines = readFileSync(auditPath, "utf8")
        .split(/\r?\n/)
        .filter(Boolean);
      for (const line of lines) {
        try {
          const entry = JSON.parse(line) as {
            action?: string;
            messageId?: string;
          };
          if (!entry?.messageId) continue;
          if (entry.action === "trash") suppressed.add(entry.messageId);
          else if (entry.action === "restore")
            suppressed.delete(entry.messageId);
        } catch {
          // skip bad lines
        }
      }
    } catch {
      return suppressed;
    }
    return suppressed;
  }

  /**
   * Drop messageIds trashed (or dry-run trashed) since fetch began.
   * Needed so mid-triage / Sender Search deletes are not written back by saveLatestBoard.
   */
  function omitSuppressedCards(cards: TriageCard[]): TriageCard[] {
    const suppressed = readSuppressedTrashIds();
    if (!suppressed.size) return cards;
    return cards.filter((c) => !suppressed.has(c.messageId));
  }

  function readFeedbackEntries(): FeedbackEntry[] {
    if (!existsSync(feedbackPath)) return [];
    try {
      const raw = readFileSync(feedbackPath, "utf8");
      const parsed = JSON.parse(raw) as unknown;
      if (!Array.isArray(parsed)) return [];
      return parsed as FeedbackEntry[];
    } catch {
      return [];
    }
  }

  async function recordFeedback(input: Omit<FeedbackEntry, "id" | "createdAt">) {
    writeQueue = writeQueue
      .then(() => {
        const entries = readFeedbackEntries();
        entries.push({
          ...input,
          id: randomUUID(),
          createdAt: Date.now(),
        });
        // Keep the file bounded.
        const trimmed = entries.slice(-500);
        writeFileSync(feedbackPath, JSON.stringify(trimmed, null, 2), "utf8");
      })
      .catch(() => {});

    return writeQueue;
  }

  function computeInsights(): {
    senderOverrides: Record<string, SenderOverride>;
    fewShotExamples: Array<{
      sender: string;
      category: TriageCardCategory;
      action: TriageCardAction;
      important: boolean;
      count: number;
    }>;
  } {
    const entries = readFeedbackEntries();
    const corrections = entries.filter((e) => {
      // Thumbs down implies a correction attempt.
      if (e.vote !== "down") return false;
      return e.correctedCategory !== e.originalCategory ||
        e.correctedAction !== e.originalAction ||
        e.important === true;
    });

    // Sender override: corrected the same way at least twice.
    const bySender = new Map<
      string,
      Map<string, { count: number; importantCount: number; category: TriageCardCategory; action: TriageCardAction }>
    >();

    for (const e of corrections) {
      const senderKey = normalizeSender(e.sender);
      const k = `${e.correctedCategory}|${e.correctedAction}`;
      if (!bySender.has(senderKey)) bySender.set(senderKey, new Map());
      const m = bySender.get(senderKey)!;
      if (!m.has(k)) {
        m.set(k, {
          count: 0,
          importantCount: 0,
          category: e.correctedCategory,
          action: e.correctedAction,
        });
      }
      const rec = m.get(k)!;
      rec.count += 1;
      if (e.important) rec.importantCount += 1;
    }

    const senderOverrides: Record<string, SenderOverride> = {};
    for (const [senderKey, m] of bySender.entries()) {
      let best: SenderOverride | null = null;
      for (const { count, importantCount, category, action } of m.values()) {
        if (count < 2) continue;
        const candidate: SenderOverride = {
          category,
          action,
          important: importantCount >= 1,
          count,
        };
        if (!best || candidate.count > best.count) best = candidate;
      }
      if (best) senderOverrides[senderKey] = best;
    }

    // Few-shot examples: last few corrections, de-duped by sender.
    const fewShotExamples: Array<{
      sender: string;
      category: TriageCardCategory;
      action: TriageCardAction;
      important: boolean;
      count: number;
    }> = [];
    const seenSenders = new Set<string>();
    const sorted = [...corrections].sort((a, b) => b.createdAt - a.createdAt);
    for (const e of sorted) {
      const senderKey = normalizeSender(e.sender);
      if (seenSenders.has(senderKey)) continue;
      seenSenders.add(senderKey);
      const o = senderOverrides[senderKey];
      fewShotExamples.push({
        sender: e.sender,
        category: e.correctedCategory,
        action: e.correctedAction,
        important: e.important,
        count: o?.count ?? 1,
      });
      if (fewShotExamples.length >= 3) break;
    }

    return { senderOverrides, fewShotExamples };
  }

  const listInbox: ToolDefinition<{
    mailbox?: MailboxId;
    limit?: number;
    offset?: number;
    beforeUid?: number;
    excludeUids?: number[];
    query?: string;
    lookbackDays?: number | null;
    scope?: MailScope;
    tabs?: GmailTab[];
    perTabLimit?: number;
  }> = {
    name: "list_inbox",
    description: "List recent messages by Gmail tab (read-only).",
    effect: "read",
    needsApproval: false,
    async execute(input) {
      const mailbox = input.mailbox ?? "gmail";
      const provider = mail.get(mailbox);
      const tabs = normalizeRequestedGmailTabs(input.tabs);
      // Preserve explicit null/0 (all-time); only fall back when omitted.
      const lookbackDays =
        input.lookbackDays === undefined
          ? config.MAIL_LOOKBACK_DAYS
          : input.lookbackDays;
      const listed = await provider.listMessages({
        mailbox,
        limit: input.limit ?? resolveMailFetchLimit(config),
        offset: input.offset ?? 0,
        beforeUid: input.beforeUid,
        excludeUids: input.excludeUids,
        query: input.query,
        lookbackDays,
        scope: input.scope ?? config.MAIL_SCOPE,
        tabs: tabs.length ? tabs : undefined,
        perTabLimit: input.perTabLimit ?? config.MAIL_PER_TAB_LIMIT,
      });
      return {
        ok: true,
        effect: "read",
        data: {
          mailbox,
          messages: listed.messages,
          pageFull: listed.pageFull,
          usedLookback: listed.usedLookback,
        },
      };
    },
  };

  const suggestCleanup: ToolDefinition<{ mailbox?: MailboxId; limit?: number }> =
    {
      name: "suggest_cleanup",
      description: "Suggest cleanup actions only — never applies them.",
      effect: "read",
      needsApproval: false,
      async execute(input) {
        const mailbox = input.mailbox ?? "gmail";
        const listed = await mail.get(mailbox).listMessages({
          limit: input.limit ?? resolveMailFetchLimit(config),
        });
        return {
          ok: true,
          effect: "read",
          data: {
            mutatesMailbox: false,
            suggestions: heuristicCleanup(listed.messages),
          },
        };
      },
    };

  const sendMessage: ToolDefinition<{ to: string; subject: string; body: string }> =
    {
      name: "send_message",
      description: "Send email (future). Requires approval.",
      effect: "write",
      needsApproval: true,
      async execute() {
        return {
          ok: false,
          effect: "write",
          error: "send_message is not implemented in v1.",
        };
      },
    };

  async function triageMailbox(
    mailbox: MailboxId = "gmail",
    onStage?: ProgressFn,
    opts?: {
      lookbackDays?: number | null;
      scope?: MailScope;
      /** Explicit Gmail tabs (Sender Search multi-select). */
      tabs?: GmailTab[];
      limit?: number;
      /** Newest-first skip for multi-batch "Load more". */
      offset?: number;
      /** Live IMAP UID cursor (preferred over count offset). */
      beforeUid?: number;
      /** Merge this batch into the existing saved board (same brand/sender groups). */
      accumulate?: boolean;
      /** Skip these message ids (already on the board). */
      excludeMessageIds?: string[];
    },
  ): Promise<TriageResult> {
    // Fetch limit ≠ LLM batch size. Fixture mode always loads the full sample set.
    const fetchLimit = opts?.limit ?? resolveMailFetchLimit(config);
    const fetchOffset = Math.max(0, Number(opts?.offset) || 0);
    const fetchBeforeUid =
      opts?.beforeUid != null && Number(opts.beforeUid) > 1
        ? Math.floor(Number(opts.beforeUid))
        : undefined;
    // Board UIDs to skip so Load more / re-fill prefers new arrivals then older.
    const boardExcludeUids = messageIdsToUids(
      opts?.excludeMessageIds?.length
        ? opts.excludeMessageIds
        : (opts?.accumulate ? getLatestBoard()?.cards ?? [] : []).map(
            (c) => c.messageId,
          ),
    );
    const excludeUids = boardExcludeUids.length
      ? boardExcludeUids
      : undefined;
    // Client Load more always accumulates; do not require beforeUid/exclude
    // (opening Days may have been empty while all-time mail remains).
    const accumulate = Boolean(opts?.accumulate);
    // Explicit null/0 = all-time; omitted → config default.
    const lookbackDays =
      opts?.lookbackDays === undefined
        ? config.MAIL_LOOKBACK_DAYS
        : opts.lookbackDays;
    const lookbackLabel =
      lookbackDays != null && Number(lookbackDays) > 0
        ? `${Math.floor(Number(lookbackDays))}d opening window`
        : "all-time (no day clamp)";
    const tabs = normalizeRequestedGmailTabs(opts?.tabs);
    const tabToScope: Record<GmailTab, Exclude<MailScope, "all">> = {
      Primary: "primary",
      Promotions: "promotions",
      Social: "social",
      Updates: "updates",
      Forums: "forums",
    };
    const scope: MailScope =
      tabs.length > 1
        ? "all"
        : tabs.length === 1
          ? tabToScope[tabs[0]!]
          : (opts?.scope ?? config.MAIL_SCOPE);
    const llmBatchSize = Math.max(1, config.MAIL_BATCH_SIZE);
    const multiExplicit = tabs.length > 1;
    log.info("triage start", {
      mailbox,
      fetchLimit,
      fetchOffset,
      fetchBeforeUid,
      excludeUids: excludeUids?.length ?? 0,
      accumulate,
      lookbackDays,
      scope,
      tabs: tabs.length ? tabs : undefined,
      llmBatchSize,
      mailMode: config.MAIL_MODE,
      fixtureCount:
        config.MAIL_MODE === "fixture" ? FIXTURES.length : undefined,
    });

    emit(onStage, {
      label: multiExplicit
        ? fetchBeforeUid != null || fetchOffset > 0
          ? `Loading more ${tabs.join(" + ")} (≤${fetchLimit}/tab, UID walk)…`
          : `Scanning ${tabs.join(" + ")} (${lookbackLabel}, ≤${fetchLimit}/tab)…`
        : scope === "all"
          ? fetchBeforeUid != null || fetchOffset > 0
            ? `Loading more Gmail tabs (≤${config.MAIL_PER_TAB_LIMIT}/tab, UID walk)…`
            : `Scanning Gmail tabs (${lookbackLabel}, ≤${config.MAIL_PER_TAB_LIMIT}/tab)…`
          : fetchBeforeUid != null
            ? `Fetching next ${fetchLimit} (before UID ${fetchBeforeUid})…`
            : fetchOffset > 0
              ? `Fetching next ${fetchLimit} (offset ${fetchOffset})…`
              : `Fetching Gmail ${scope} (${lookbackLabel}, ${fetchLimit} emails)…`,
      phase: "fetch",
      current: 0,
      total: 0,
      percent: 0,
      etaSeconds: null,
    });

    const classicAllTabs = scope === "all" && !tabs.length;
    const pageLimit = classicAllTabs
      ? config.MAIL_PER_TAB_LIMIT
      : fetchLimit;
    const multiTab = classicAllTabs || tabs.length > 1;

    // Exclude-board fill: newest not-on-board first (ignore beforeUid clamp so
    // new arrivals above the prior min UID are included). Otherwise prefer
    // beforeUid over count offset for truncated SEARCH.
    // Load more / accumulate always drops Days (all-time UID walk).
    const listLookback =
      accumulate ||
      excludeUids ||
      fetchBeforeUid != null ||
      fetchOffset > 0
        ? null
        : lookbackDays;
    const listed = await runTool(listInbox, {
      mailbox,
      limit: fetchLimit,
      offset:
        excludeUids || fetchBeforeUid != null || accumulate
          ? 0
          : fetchOffset,
      beforeUid: excludeUids ? undefined : fetchBeforeUid,
      excludeUids,
      lookbackDays: listLookback,
      scope,
      tabs: tabs.length ? tabs : undefined,
      perTabLimit: pageLimit,
    });
    if (!listed.ok) {
      throw new Error(listed.error || "list_inbox failed");
    }

    const listedData = listed.data as {
      messages: MessageSummary[];
      pageFull?: boolean;
      usedLookback?: boolean;
    };
    const listedMessages = listedData.messages;
    // Pagination must use the pre-suppress listed page (UID window size).
    const listedCount = listedMessages.length;
    const usedOpeningLookback = Boolean(listedData.usedLookback);
    const pageHasMore = computeBatchHasMore({
      listedMessages,
      pageLimit,
      multiTab,
      pageFull: listedData.pageFull,
      usedOpeningLookback,
    });
    // Hide messages already moved to Trash (or dry-run trashed) until undo/restore.
    const suppressed = readSuppressedTrashIds();
    const messages =
      suppressed.size === 0
        ? listedMessages
        : listedMessages.filter((m) => !suppressed.has(m.id));
    const total = messages.length;

    emit(onStage, {
      label: `Fetched ${total} email${total === 1 ? "" : "s"}`,
      phase: "fetch",
      current: 0,
      total,
      percent: total === 0 ? 100 : 2,
      etaSeconds: null,
      cards: [],
    });

    const { senderOverrides, fewShotExamples } = computeInsights();

    // Heuristics first: Suggested delete / keep / archive come from deterministic
    // rules (+ user feedback overrides). The LLM only writes narrative + card blurbs.
    const baseSuggestions = heuristicCleanup(messages);
    const baseSuggestionsById = new Map(
      baseSuggestions.map((s) => [s.messageId, s] as const),
    );

    const categoryById: Record<string, TriageCardCategory> = {};
    const actionById: Record<string, TriageCardAction> = {};
    const importantById: Record<string, boolean> = {};
    const deleteMetaById: Record<
      string,
      { reason: string; confidence: number }
    > = {};
    const suggestions: CleanupSuggestion[] = [];
    const partialCards: TriageCard[] = [];

    const classifyStarted = Date.now();
    let i = 0;
    for (const m of messages) {
      i += 1;
      const baseCategory = categorizeMessage(m);
      const baseSuggestion = baseSuggestionsById.get(m.id);
      if (!baseSuggestion) continue;

      const senderKey = normalizeSender(m.from);
      const override = senderOverrides[senderKey];
      const important = Boolean(override?.important);

      let category: TriageCardCategory = override
        ? override.category
        : baseCategory;
      let action: TriageCardAction = override
        ? override.action
        : baseSuggestion.action;
      let reason = override
        ? `User feedback override: ${override.category}/${override.action}.`
        : baseSuggestion.reason;
      let confidence = baseSuggestion.confidence ?? 0.6;

      // Safety: never suggest delete for personal, receipts, important senders, or low confidence.
      const neverDelete =
        important ||
        category === "Personal" ||
        category === "Receipts" ||
        baseCategory === "Personal" ||
        baseCategory === "Receipts";

      if (!override && !neverDelete && action === "delete") {
        if (confidence >= DELETE_CONFIDENCE_MIN) {
          category = "Delete";
          deleteMetaById[m.id] = { reason, confidence };
        } else {
          // Unsure → keep out of Suggested delete.
          action = "unsubscribe";
          reason =
            "Possible junk but confidence too low for delete — review manually.";
        }
      } else if (override?.action === "delete" && !neverDelete) {
        category = "Delete";
        confidence = Math.max(confidence, 0.9);
        deleteMetaById[m.id] = { reason, confidence };
      } else if (neverDelete && action === "delete") {
        action = "keep";
        category = baseCategory === "Receipts" ? "Receipts" : "Personal";
        reason =
          "Protected (personal/receipt/important sender) — delete suggestion blocked.";
      }

      // If override moved something out of delete, respect display category.
      if (override && override.category !== "Delete" && action !== "delete") {
        category = override.category;
      }

      categoryById[m.id] = category;
      actionById[m.id] = action;
      importantById[m.id] = important;

      const proposedLabel =
        action === "label"
          ? baseSuggestion.proposedLabel ??
            (category === "Receipts" ? "Receipts" : category)
          : baseSuggestion.proposedLabel;

      suggestions.push({
        ...baseSuggestion,
        action,
        reason,
        proposedLabel,
        confidence,
      });

      const whySignals =
        (baseSuggestion.whySignals && baseSuggestion.whySignals.length
          ? baseSuggestion.whySignals
          : reason
            ? [reason.slice(0, 80)]
            : []
        ).slice(0, 2);

      const senderSubtype = classifySubtype(m);

      partialCards.push({
        messageId: m.id,
        from: m.from,
        subject: m.subject,
        summary: m.snippet.slice(0, 120),
        category,
        action,
        important,
        deleteReason: deleteMetaById[m.id]?.reason,
        deleteConfidence: deleteMetaById[m.id]?.confidence,
        whySignals,
        gmailTab: m.gmailTab ?? null,
        gmailLabels: displayGmailLabels(m.labels, m.gmailTab),
        hasListUnsubscribe: Boolean(m.hasListUnsubscribe),
        listUnsubscribeUrl: m.listUnsubscribeUrl ?? null,
        senderSubtype,
        unread: m.unread,
        receivedAt: m.receivedAt,
      });

      const elapsedSec = Math.max(0.05, (Date.now() - classifyStarted) / 1000);
      const avgPerEmail = elapsedSec / i;
      const etaSeconds =
        i < total ? Math.max(1, Math.round(avgPerEmail * (total - i))) : 0;
      // Classify fills 0→70% of the overall bar.
      const percent =
        total === 0 ? 70 : Math.min(70, Math.round((i / total) * 70));

      const liveGroups = clusterBySender(
        partialCards.map((c) => ({
          id: c.messageId,
          from: c.from,
          subject: c.subject,
          snippet: c.summary,
          labels: c.gmailLabels || [],
          hasListUnsubscribe: c.hasListUnsubscribe,
          listUnsubscribeUrl: c.listUnsubscribeUrl,
          gmailTab: (c.gmailTab as GmailTab | null) ?? null,
          category: c.category,
          action: c.action,
        })),
      );
      const groupStats = summarizeGroupCounts(liveGroups);

      emit(onStage, {
        label: `Classifying ${i}/${total} emails · ${groupStats.groupCount} groups`,
        phase: "classify",
        current: i,
        total,
        percent,
        etaSeconds,
        // Re-read audit so mid-classify Trash deletes do not keep painting on the board.
        cards: omitSuppressedCards(partialCards),
        groupCount: groupStats.groupCount,
        senderCount: groupStats.senderCount,
      });

      // Yield so the dashboard poll can see each increment on a slow lab UI.
      if (total > 1) {
        await sleep(Math.min(80, Math.max(25, Math.floor(600 / total))));
      }
    }

    const columnIds = categoryStore.getModel().columns.map((c) => c.id);
    const categories = emptyBoardCategories(columnIds);
    for (const m of messages) {
      let category = categoryById[m.id] ?? categorizeMessage(m);
      if (!categories[category]) category = "Other";
      const line = `${m.subject} — ${m.from}`.slice(0, 120);
      if (!categories[category]) categories[category] = [];
      categories[category].push(line);
      categoryById[m.id] = category;
    }

    const unread = messages.filter((m) => m.unread).length;
    const headline = `${messages.length} msgs, ${unread} unread (${mailbox})`;
    const catalog = compactCatalog(categories);
    const suggestionText = suggestions
      .slice(0, 10)
      .map((s) => `- ${s.action}: ${s.reason}`)
      .join("\n");

    const fewShotText =
      fewShotExamples.length === 0
        ? "- None yet."
        : fewShotExamples
            .map(
              (e) =>
                `- ${e.sender}: ${e.category}/${e.action}${
                  e.important ? " (important)" : ""
                }`,
            )
            .join("\n");

    let narrative: string;
    let usedFallback = false;
    const cardSummaries = new Map<string, string>();

    const classifyMs = Date.now() - classifyStarted;
    // Prefer heuristics for clear junk / receipts / shipping — LLM only on ambiguous keep cards.
    const llmTargets = messages.filter((m) => {
      const cat = categoryById[m.id];
      const act = actionById[m.id];
      const conf = deleteMetaById[m.id]?.confidence ?? 0;
      if (cat === "Delete" && conf >= DELETE_CONFIDENCE_MIN) return false;
      if (cat === "Receipts") return false;
      const subtype = classifySubtype(m);
      if (subtype === "Orders" || subtype === "Shipping") return false;
      if (act === "delete" && conf >= DELETE_CONFIDENCE_MIN) return false;
      return true;
    });
    const batchCount = Math.max(
      1,
      Math.ceil(Math.max(llmTargets.length, 1) / llmBatchSize),
    );
    // Rough summarize ETA scales with LLM batch count on slow CPU models.
    const summarizeEtaGuess = Math.max(
      20,
      Math.round(
        Math.max(classifyMs / 1000, 10) *
          Math.max(1, Math.ceil(llmTargets.length / llmBatchSize)),
      ),
    );
    const summarizeStarted = Date.now();
    const finalGroupStats = summarizeGroupCounts(
      clusterBySender(
        partialCards.map((c) => ({
          id: c.messageId,
          from: c.from,
          subject: c.subject,
          snippet: c.summary,
          labels: c.gmailLabels || [],
          hasListUnsubscribe: c.hasListUnsubscribe,
          listUnsubscribeUrl: c.listUnsubscribeUrl,
          gmailTab: (c.gmailTab as GmailTab | null) ?? null,
          category: c.category,
          action: c.action,
        })),
      ),
    );

    try {
      emit(onStage, {
        label: `Summarizing with model (${llmTargets.length}/${total} ambiguous; ${finalGroupStats.groupCount} groups)…`,
        phase: "summarize",
        // Classification is done; keep the email count at total so a refresh
        // does not paint "0/N emails" while the model is still summarizing.
        current: total,
        total,
        percent: 72,
        etaSeconds: summarizeEtaGuess,
        cards: omitSuppressedCards(partialCards),
        groupCount: finalGroupStats.groupCount,
        senderCount: finalGroupStats.senderCount,
      });

      const narrativeResponse = await llm.complete(
        TRIAGE_SYSTEM,
        [
          `Inbox already categorized — write NARRATIVE + HEADLINE + CATEGORIES + CLEANUP.`,
          `Fetched: ${total} messages. Sender groups: ${finalGroupStats.groupCount}. LLM targets: ${llmTargets.length} (skipped clear delete/order/shipping/receipt). Batch size: ${llmBatchSize}.`,
          `Headline seed: ${headline}`,
          `Catalog:`,
          `${catalog}`,
          `Suggestions:`,
          `${suggestionText}`,
          ``,
          `Few-shot sender corrections:`,
          `${fewShotText}`,
          ``,
          `Custom categories (for future labeling; do not invent deletes):`,
          categoryStore.promptBlock(),
        ].join("\n"),
      );

      const narrativeMarker = "NARRATIVE:";
      const cardsMarker = "CARD_SUMMARIES:";
      const narrativeIdx = narrativeResponse.indexOf(narrativeMarker);
      const cardsIdxEarly = narrativeResponse.indexOf(cardsMarker);

      if (
        narrativeIdx !== -1 &&
        cardsIdxEarly !== -1 &&
        cardsIdxEarly > narrativeIdx
      ) {
        narrative = narrativeResponse
          .slice(narrativeIdx + narrativeMarker.length, cardsIdxEarly)
          .trim();
      } else if (narrativeIdx !== -1) {
        narrative = narrativeResponse
          .slice(narrativeIdx + narrativeMarker.length)
          .trim();
      } else {
        narrative = narrativeResponse.trim();
      }
      narrative = narrative.replace(/^NARRATIVE:\s*/i, "").trim();

      for (let batchIndex = 0; batchIndex < batchCount; batchIndex++) {
        const start = batchIndex * llmBatchSize;
        const chunk = llmTargets.slice(start, start + llmBatchSize);
        if (chunk.length === 0) break;

        const messageHints = chunk
          .map((m) => {
            const category = categoryById[m.id] ?? categorizeMessage(m);
            const action =
              actionById[m.id] ??
              baseSuggestionsById.get(m.id)?.action ??
              "keep";
            return `- ${m.id}\n  from: ${m.from}\n  subject: ${m.subject}\n  hint: ${category}/${action}\n  snippet: ${m.snippet}`;
          })
          .join("\n");

        const summarizeElapsed = Math.floor(
          (Date.now() - summarizeStarted) / 1000,
        );
        emit(onStage, {
          label: `Summarizing with model (batch ${batchIndex + 1}/${batchCount}, ${llmTargets.length} ambiguous)…`,
          phase: "summarize",
          current: total,
          total,
          percent: Math.min(
            95,
            72 + Math.round(((batchIndex + 1) / batchCount) * 23),
          ),
          etaSeconds: Math.max(5, summarizeEtaGuess - summarizeElapsed),
          cards: omitSuppressedCards(partialCards),
          groupCount: finalGroupStats.groupCount,
          senderCount: finalGroupStats.senderCount,
        });

        const cardResponse = await llm.complete(
          [
            "You write one-line card summaries for personal email.",
            "Output exactly:",
            "CARD_SUMMARIES:",
            "- <messageId>: <one short summary>",
            "No other sections.",
          ].join("\n"),
          [
            `Batch ${batchIndex + 1}/${batchCount} of ${llmTargets.length} ambiguous messages (${total} fetched).`,
            `Messages:`,
            messageHints,
          ].join("\n"),
        );

        const cardsIdx = cardResponse.indexOf(cardsMarker);
        const cardsText =
          cardsIdx !== -1
            ? cardResponse.slice(cardsIdx + cardsMarker.length).trim()
            : cardResponse.trim();
        for (const line of cardsText.split(/\r?\n/)) {
          const m = /^\s*[-•]\s*([^:]+?)\s*:\s*(.+)\s*$/.exec(line);
          if (!m) continue;
          const messageId = m[1].trim();
          const summary = m[2].trim();
          if (messageId && summary) cardSummaries.set(messageId, summary);
        }
      }

      if (!narrative.trim() || !narrative.includes("HEADLINE:")) {
        usedFallback = true;
        emit(onStage, {
          label: "Model output unexpected; using structured fallback…",
          phase: "summarize",
          current: total,
          total,
          percent: 90,
          etaSeconds: Math.max(
            1,
            summarizeEtaGuess -
              Math.floor((Date.now() - summarizeStarted) / 1000),
          ),
          cards: omitSuppressedCards(partialCards),
          groupCount: finalGroupStats.groupCount,
          senderCount: finalGroupStats.senderCount,
        });
        narrative = fallbackNarrative(headline, categories, suggestions);
      }
    } catch (err) {
      log.warn("triage LLM failed; using structured fallback", {
        error: String(err),
      });
      usedFallback = true;
      emit(onStage, {
        label: "Model unavailable/slow; using structured fallback…",
        phase: "summarize",
        current: total,
        total,
        percent: 90,
        etaSeconds: null,
        cards: omitSuppressedCards(partialCards),
        groupCount: finalGroupStats.groupCount,
        senderCount: finalGroupStats.senderCount,
      });
      narrative = fallbackNarrative(headline, categories, suggestions);
    }

    let cards: TriageCard[] = messages.map((m) => {
      const summary = cardSummaries.get(m.id) ?? `${m.snippet}`.slice(0, 120);
      const meta = deleteMetaById[m.id];
      const base = baseSuggestionsById.get(m.id);
      const whySignals = (
        base?.whySignals?.length
          ? base.whySignals
          : meta?.reason
            ? [meta.reason.slice(0, 80)]
            : base?.reason
              ? [base.reason.slice(0, 80)]
              : []
      ).slice(0, 2);
      return {
        messageId: m.id,
        from: m.from,
        subject: m.subject,
        summary,
        category: categoryById[m.id] ?? categorizeMessage(m),
        action: actionById[m.id] ?? baseSuggestionsById.get(m.id)!.action,
        important: Boolean(importantById[m.id]),
        deleteReason: meta?.reason,
        deleteConfidence: meta?.confidence,
        whySignals,
        gmailTab: m.gmailTab ?? null,
        gmailLabels: displayGmailLabels(m.labels, m.gmailTab),
        hasListUnsubscribe: Boolean(m.hasListUnsubscribe),
        listUnsubscribeUrl: m.listUnsubscribeUrl ?? null,
        senderSubtype: classifySubtype(m),
        unread: m.unread,
        receivedAt: m.receivedAt,
      };
    });

    // Page size = pre-suppress listed count (not post-Trash cards.length).
    const batchFetched = listedCount;
    const hasMore = pageHasMore;

    // Snapshot prior board before merge. Load more often sends offset=0 with
    // excludeMessageIds / beforeUid, so request fetchOffset is not cumulative.
    const priorBoard = accumulate ? getLatestBoard() : null;
    const priorLoaded = accumulate
      ? Math.max(
          Number(priorBoard?.nextOffset) || 0,
          Number(priorBoard?.fetchedCount) || 0,
          priorBoard?.cards?.length ?? 0,
        )
      : 0;

    // Multi-batch: fold this page into the prior board so sender groups accumulate.
    if (accumulate) {
      const prior = priorBoard?.cards ?? [];
      const byId = new Map(prior.map((c) => [c.messageId, c] as const));
      for (const c of cards) byId.set(c.messageId, c);
      cards = [...byId.values()].sort((a, b) =>
        String(b.receivedAt || "").localeCompare(String(a.receivedAt || "")),
      );
    }

    // Mid-triage Sender Search deletes write audit while this run still holds cards in memory.
    // Drop them before progress/done emit and saveLatestBoard so Trash stays sticky.
    cards = omitSuppressedCards(cards);

    const groups = clusterBySender(
      cards.map((c) => ({
        id: c.messageId,
        from: c.from,
        subject: c.subject,
        snippet: c.summary,
        labels: c.gmailLabels || [],
        hasListUnsubscribe: c.hasListUnsubscribe,
        listUnsubscribeUrl: c.listUnsubscribeUrl,
        gmailTab: (c.gmailTab as GmailTab | null) ?? null,
        category: c.category,
        action: c.action,
      })),
    );
    const doneStats = summarizeGroupCounts(groups);
    // Cumulative "Loaded N" across Triage + Load more (not just this request's offset).
    const nextOffset = Math.max(priorLoaded + listedCount, cards.length);
    let nextBeforeUid: number | undefined;
    for (const m of listedMessages) {
      const uidMatch = /^gmail-uid-(\d+)$/.exec(m.id);
      if (!uidMatch) continue;
      const uid = Number(uidMatch[1]);
      if (!Number.isFinite(uid)) continue;
      if (nextBeforeUid === undefined || uid < nextBeforeUid) {
        nextBeforeUid = uid;
      }
    }

    emit(onStage, {
      label: `Done · fetched ${batchFetched} of batch ${pageLimit} · ${doneStats.senderCount} senders / ${doneStats.groupCount} subtype groups${
        accumulate ? ` · ${cards.length} total on board` : ""
      }.`,
      phase: "done",
      current: total,
      total,
      percent: 100,
      etaSeconds: 0,
      cards,
      groupCount: doneStats.groupCount,
      senderCount: doneStats.senderCount,
    });

    const model = categoryStore.getModel();
    return {
      mailbox,
      headline,
      categories,
      suggestions,
      narrative,
      messages,
      source: mail.get(mailbox).label,
      usedFallback,
      cards,
      fetchedCount: cards.length,
      batchFetched,
      nextOffset,
      nextBeforeUid,
      hasMore,
      groups,
      scope,
      tabs: tabs.length ? tabs : undefined,
      tabCounts: tabCountsFromCards(cards),
      categoryModel: model,
    };
  }

  const boardPath = join(config.stateDir, "latest-board.json");

  type SavedBoard = {
    savedAt: string;
    mailbox: MailboxId;
    headline: string;
    narrative: string;
    source: string;
    cards: TriageCard[];
    mailMode: string;
    fixtureSetVersion: string | null;
    fetchedCount: number;
    scope?: MailScope;
    tabCounts?: Partial<Record<GmailTab, number>>;
    /** Pagination cursor for Sender Search Load more (survives refresh). */
    nextOffset?: number;
    nextBeforeUid?: number;
    hasMore?: boolean;
    batchFetched?: number;
  };

  function boardMeta() {
    return {
      mailMode: config.MAIL_MODE,
      fixtureSetVersion:
        config.MAIL_MODE === "fixture" ? FIXTURE_SET_VERSION : null,
    };
  }

  function saveLatestBoard(result: TriageResult) {
    const payload: SavedBoard = {
      savedAt: new Date().toISOString(),
      mailbox: result.mailbox,
      headline: result.headline,
      narrative: result.narrative,
      source: result.source,
      cards: omitSuppressedCards(result.cards || []),
      fetchedCount: result.fetchedCount,
      scope: result.scope,
      tabCounts: result.tabCounts,
      nextOffset: result.nextOffset,
      nextBeforeUid: result.nextBeforeUid,
      hasMore: result.hasMore,
      batchFetched: result.batchFetched,
      ...boardMeta(),
    };
    try {
      writeFileSync(boardPath, JSON.stringify(payload, null, 2), "utf8");
    } catch (err) {
      log.warn("failed to persist latest board", { error: String(err) });
    }
  }

  function saveLatestBoardCards(cards: TriageCard[]): TriageCard[] {
    const existing = getLatestBoard();
    const payload: SavedBoard = {
      savedAt: new Date().toISOString(),
      mailbox: existing?.mailbox ?? "gmail",
      headline: existing?.headline ?? `${cards.length} msgs`,
      narrative: existing?.narrative ?? "",
      source: existing?.source ?? "board",
      cards,
      fetchedCount: cards.length,
      scope: existing?.scope,
      tabCounts: tabCountsFromCards(cards),
      // Keep pagination across Keep/Delete so Load more stays available.
      nextOffset: existing?.nextOffset,
      nextBeforeUid: existing?.nextBeforeUid,
      hasMore: existing?.hasMore,
      batchFetched: existing?.batchFetched,
      ...boardMeta(),
    };
    try {
      writeFileSync(boardPath, JSON.stringify(payload, null, 2), "utf8");
    } catch (err) {
      log.warn("failed to persist latest board cards", { error: String(err) });
    }
    return cards;
  }

  function removeCardsFromBoard(messageIds: string[]): TriageCard[] {
    const board = getLatestBoard();
    if (!board?.cards?.length) return [];
    const removed = new Set(messageIds);
    const next = board.cards.filter((c) => !removed.has(c.messageId));
    if (next.length === board.cards.length) return board.cards;
    return saveLatestBoardCards(next);
  }

  function patchBoardCards(
    patches: Array<{
      messageId: string;
      category?: TriageCardCategory;
      action?: TriageCardAction;
      important?: boolean;
      whySignals?: string[];
      deleteReason?: string;
    }>,
  ): TriageCard[] {
    const board = getLatestBoard();
    if (!board?.cards?.length) return [];
    const byId = new Map(patches.map((p) => [p.messageId, p] as const));
    let changed = false;
    const next = board.cards.map((card) => {
      const patch = byId.get(card.messageId);
      if (!patch) return card;
      changed = true;
      return {
        ...card,
        ...(patch.category != null ? { category: patch.category } : {}),
        ...(patch.action != null ? { action: patch.action } : {}),
        ...(patch.important != null ? { important: patch.important } : {}),
        ...(patch.whySignals != null ? { whySignals: patch.whySignals } : {}),
        ...(patch.deleteReason != null
          ? { deleteReason: patch.deleteReason }
          : {}),
      };
    });
    if (!changed) return board.cards;
    return saveLatestBoardCards(next);
  }

  function getLatestBoard(): SavedBoard | null {
    if (!existsSync(boardPath)) return null;
    try {
      const raw = readFileSync(boardPath, "utf8");
      const parsed = JSON.parse(raw) as SavedBoard;
      if (!parsed || !Array.isArray(parsed.cards)) return null;

      // Drop boards from a different mail mode or older fixture set.
      if (parsed.mailMode && parsed.mailMode !== config.MAIL_MODE) {
        log.info("ignoring persisted board (mail mode mismatch)", {
          saved: parsed.mailMode,
          current: config.MAIL_MODE,
        });
        return null;
      }
      if (config.MAIL_MODE === "fixture") {
        if (parsed.fixtureSetVersion !== FIXTURE_SET_VERSION) {
          log.info("ignoring persisted board (fixture set mismatch)", {
            saved: parsed.fixtureSetVersion ?? null,
            current: FIXTURE_SET_VERSION,
            savedCards: parsed.cards.length,
          });
          return null;
        }
      }
      return parsed;
    } catch {
      return null;
    }
  }

  // Persist after every successful triage so the board is the source of truth.
  const triageMailboxAndSave = async (
    mailbox: MailboxId = "gmail",
    onStage?: ProgressFn,
    opts?: {
      lookbackDays?: number | null;
      scope?: MailScope;
      tabs?: GmailTab[];
      limit?: number;
      offset?: number;
      beforeUid?: number;
      accumulate?: boolean;
      excludeMessageIds?: string[];
    },
  ): Promise<TriageResult> => {
    const result = await triageMailbox(mailbox, onStage, opts);
    // Final gate: anything trashed while this run was in flight stays off disk + return value.
    const cards = omitSuppressedCards(result.cards || []);
    if (cards.length !== result.cards.length) {
      result.cards = cards;
      result.fetchedCount = cards.length;
      result.tabCounts = tabCountsFromCards(cards);
      result.groups = clusterBySender(
        cards.map((c) => ({
          id: c.messageId,
          from: c.from,
          subject: c.subject,
          snippet: c.summary,
          labels: c.gmailLabels || [],
          hasListUnsubscribe: c.hasListUnsubscribe,
          listUnsubscribeUrl: c.listUnsubscribeUrl,
          gmailTab: (c.gmailTab as GmailTab | null) ?? null,
          category: c.category,
          action: c.action,
        })),
      );
    }
    saveLatestBoard(result);
    return result;
  };

  async function chat(
    message: string,
    onStage?: ProgressFn,
  ): Promise<{
    reply: string;
    cards?: TriageCard[];
    boardUpdated?: boolean;
    headline?: string;
  }> {
    const lower = message.toLowerCase();
    const wantOutlook =
      lower.includes("outlook") || lower.includes("work mail");
    const mailbox: MailboxId =
      wantOutlook && (mail.outlook || config.MAIL_MODE === "fixture")
        ? "outlook-web"
        : "gmail";

    // Any inbox/summary/categorize/cleanup ask fills the kanban via the same pipeline.
    if (
      /clean|tid(y|ying)|unsub|archive|label/.test(lower) ||
      /summar|inbox|digest|categ|triage|mail|email/.test(lower)
    ) {
      const result = await triageMailboxAndSave(mailbox, onStage);
      const counts = result.cards.reduce(
        (acc, c) => {
          acc[c.category] = (acc[c.category] || 0) + 1;
          return acc;
        },
        {} as Record<string, number>,
      );
      const countLine = Object.entries(counts)
        .map(([k, n]) => `${k}: ${n}`)
        .join(" · ");
      const reply = [
        result.headline,
        countLine ? `Board updated — ${countLine}.` : "Board updated.",
        "See the kanban columns for each email card (category + suggested action).",
        "v1 is read-only: suggestions are not applied.",
        result.usedFallback
          ? "(Used structured fallback because the local model was slow/unavailable.)"
          : "",
      ]
        .filter(Boolean)
        .join("\n");
      return {
        reply,
        cards: result.cards,
        boardUpdated: true,
        headline: result.headline,
      };
    }

    try {
      emit(onStage, {
        label: "Thinking with model…",
        phase: "think",
        current: 0,
        total: 1,
        percent: 15,
        etaSeconds: Math.max(30, Math.round(config.LLM_TIMEOUT_MS / 3000)),
      });
      const reply = await llm.complete(
        [
          "Read-only personal email helper. Short answers.",
          "Refuse send/delete/archive/label. Use HEADLINE/CATEGORIES/CLEANUP when summarizing.",
        ].join(" "),
        message.slice(0, config.LLM_MAX_INPUT_CHARS),
      );
      emit(onStage, {
        label: "Done.",
        phase: "done",
        current: 1,
        total: 1,
        percent: 100,
        etaSeconds: 0,
      });
      return { reply };
    } catch (err) {
      emit(onStage, {
        label: "Model unavailable/slow.",
        phase: "error",
        current: 0,
        total: 1,
        percent: 100,
        etaSeconds: null,
      });
      return {
        reply: `Local model timed out or is unavailable (${String(err)}). Try again after Ollama finishes loading, or run a triage request for the structured fallback.`,
      };
    }
  }

  return {
    listInbox,
    suggestCleanup,
    sendMessage,
    triageMailbox: triageMailboxAndSave,
    chat,
    recordFeedback,
    getLatestBoard,
    saveLatestBoardCards,
    removeCardsFromBoard,
    patchBoardCards,
    getCategoryModel: categoryStore.getModel,
    upsertCustomCategory: categoryStore.upsertCustom,
    removeCustomCategory: categoryStore.removeCustom,
    saveColumns: categoryStore.saveColumns,
    runTool,
  };
}

export type TriageTools = ReturnType<typeof createTriageTools>;
