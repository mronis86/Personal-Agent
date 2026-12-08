import type { AppConfig } from "../config.js";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { heuristicCleanup } from "../mail/fixtures.js";
import type { MailServices } from "../mail/index.js";
import type {
  CleanupSuggestion,
  MailboxId,
  MessageSummary,
} from "../mail/types.js";
import type { LlmClient } from "../llm/client.js";
import { log } from "../logger.js";
import { runTool, type ToolDefinition } from "./tools.js";

export type TriageCardCategory =
  | "Personal"
  | "Receipts"
  | "Promotions"
  | "Updates"
  | "Other";

export type TriageCardAction = CleanupSuggestion["action"];

export type TriageCard = {
  messageId: string;
  from: string;
  subject: string;
  summary: string;
  category: TriageCardCategory;
  action: TriageCardAction;
  important: boolean;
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
  usedFallback?: boolean;
};

const TRIAGE_SYSTEM = [
  "You summarize personal email. Read-only.",
  "Output exactly two sections, in this order:",
  "NARRATIVE:",
  "HEADLINE: <one short line>",
  "CATEGORIES:",
  "- Personal: ...",
  "- Receipts: ...",
  "- Promotions: ...",
  "- Updates: ...",
  "- Other: ...",
  "CLEANUP (suggestions only):",
  "- ...",
  "Rules: short bullets, no fluff, never claim you sent/archived/labeled/deleted.",
  "CARD_SUMMARIES:",
  "- <messageId>: <one short summary for that message>",
  "No markdown code fences.",
].join("\n");

function categorize(messages: MessageSummary[]): Record<string, string[]> {
  const cats: Record<string, string[]> = {
    Personal: [],
    Receipts: [],
    Promotions: [],
    Updates: [],
    Other: [],
  };
  for (const m of messages) {
    const labels = m.labels.map((l) => l.toUpperCase());
    const line = `${m.subject} — ${m.from}`.slice(0, 120);
    if (labels.some((l) => l.includes("PROMOTION"))) cats.Promotions.push(line);
    else if (labels.some((l) => l.includes("PURCHASE"))) cats.Receipts.push(line);
    else if (labels.some((l) => l.includes("UPDATE"))) cats.Updates.push(line);
    else if (labels.some((l) => l.includes("PERSONAL")) || m.unread)
      cats.Personal.push(line);
    else cats.Other.push(line);
  }
  return cats;
}

function categorizeMessage(message: MessageSummary): TriageCardCategory {
  const labels = message.labels.map((l) => l.toUpperCase());
  if (labels.some((l) => l.includes("PROMOTION"))) return "Promotions";
  if (labels.some((l) => l.includes("PURCHASE"))) return "Receipts";
  if (labels.some((l) => l.includes("UPDATE"))) return "Updates";
  if (labels.some((l) => l.includes("PERSONAL")) || message.unread)
    return "Personal";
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
  type ProgressFn = (stage: string) => void;

  type FeedbackVote = "up" | "down";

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
  let writeQueue: Promise<void> = Promise.resolve();

  function normalizeSender(sender: string): string {
    const s = sender.trim().toLowerCase();
    const m = /<([^>]+)>/.exec(s);
    return (m?.[1] ?? s).trim();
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
    query?: string;
  }> = {
    name: "list_inbox",
    description: "List recent messages (read-only).",
    effect: "read",
    needsApproval: false,
    async execute(input) {
      const mailbox = input.mailbox ?? "gmail";
      const provider = mail.get(mailbox);
      const messages = await provider.listMessages({
        mailbox,
        limit: input.limit ?? config.MAIL_BATCH_SIZE,
        query: input.query,
      });
      return { ok: true, effect: "read", data: { mailbox, messages } };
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
        const messages = await mail.get(mailbox).listMessages({
          limit: input.limit ?? config.MAIL_BATCH_SIZE,
        });
        return {
          ok: true,
          effect: "read",
          data: {
            mutatesMailbox: false,
            suggestions: heuristicCleanup(messages),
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
  ): Promise<TriageResult> {
    log.info("triage start", { mailbox, batch: config.MAIL_BATCH_SIZE });
    onStage?.(`Fetching emails (${mailbox})…`);
    const listed = await runTool(listInbox, {
      mailbox,
      limit: config.MAIL_BATCH_SIZE,
    });
    if (!listed.ok) {
      throw new Error(listed.error || "list_inbox failed");
    }

    const messages = (listed.data as { messages: MessageSummary[] }).messages;
    onStage?.(
      `Classifying ${messages.length} message${
        messages.length === 1 ? "" : "s"
      }…`,
    );

    const { senderOverrides, fewShotExamples } = computeInsights();

    // Base actions from heuristics, then apply sender overrides (trained over time).
    const baseSuggestions = heuristicCleanup(messages);
    const baseSuggestionsById = new Map(
      baseSuggestions.map((s) => [s.messageId, s] as const),
    );

    const categoryById: Record<string, TriageCardCategory> = {};
    const actionById: Record<string, TriageCardAction> = {};
    const importantById: Record<string, boolean> = {};

    const suggestions: CleanupSuggestion[] = [];
    for (const m of messages) {
      const baseCategory = categorizeMessage(m);
      const baseSuggestion = baseSuggestionsById.get(m.id);
      if (!baseSuggestion) continue;

      const senderKey = normalizeSender(m.from);
      const override = senderOverrides[senderKey];

      const category = override ? override.category : baseCategory;
      const action = override ? override.action : baseSuggestion.action;
      const important = Boolean(override?.important);

      categoryById[m.id] = category;
      actionById[m.id] = action;
      importantById[m.id] = important;

      const reason = override
        ? `User feedback override: ${override.category}/${override.action}.`
        : baseSuggestion.reason;

      // If we switched to "label" but the heuristic had no proposed label,
      // pick a sensible default so the UI badge stays readable.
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
      });
    }

    const categories: Record<TriageCardCategory, string[]> = {
      Personal: [],
      Receipts: [],
      Promotions: [],
      Updates: [],
      Other: [],
    };
    for (const m of messages) {
      const category = categoryById[m.id] ?? categorizeMessage(m);
      const line = `${m.subject} — ${m.from}`.slice(0, 120);
      categories[category].push(line);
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

    const messageHints = messages
      .slice(0, 12)
      .map((m) => {
        const category = categoryById[m.id] ?? categorizeMessage(m);
        const action = actionById[m.id] ?? baseSuggestionsById.get(m.id)?.action ?? "keep";
        return `- ${m.id}\n  from: ${m.from}\n  subject: ${m.subject}\n  hint: ${category}/${action}\n  snippet: ${m.snippet}`;
      })
      .join("\n");

    let narrative: string;
    let usedFallback = false;
    const cardSummaries = new Map<string, string>();

    try {
      onStage?.("Summarizing with model…");
      const response = await llm.complete(
        TRIAGE_SYSTEM,
        [
          `Inbox batch (already categorized).`,
          `Headline: ${headline}`,
          `Catalog:`,
          `${catalog}`,
          `Suggestions:`,
          `${suggestionText}`,
          ``,
          `Few-shot sender corrections (for better summaries, not write actions):`,
          `${fewShotText}`,
          ``,
          `Messages:`,
          messageHints,
        ].join("\n"),
      );

      // Parse the response into narrative + per-message card summaries.
      const narrativeMarker = "NARRATIVE:";
      const cardsMarker = "CARD_SUMMARIES:";
      const narrativeIdx = response.indexOf(narrativeMarker);
      const cardsIdx = response.indexOf(cardsMarker);

      if (narrativeIdx !== -1 && cardsIdx !== -1 && cardsIdx > narrativeIdx) {
        narrative = response
          .slice(narrativeIdx + narrativeMarker.length, cardsIdx)
          .trim();
      } else {
        narrative = response.trim();
      }
      narrative = narrative.replace(/^NARRATIVE:\s*/i, "").trim();

      if (cardsIdx !== -1) {
        const cardsText = response
          .slice(cardsIdx + cardsMarker.length)
          .trim();
        const lines = cardsText.split(/\r?\n/);
        for (const line of lines) {
          const m = /^\s*[-•]\s*([^:]+?)\s*:\s*(.+)\s*$/.exec(line);
          if (!m) continue;
          const messageId = m[1].trim();
          const summary = m[2].trim();
          if (messageId && summary) cardSummaries.set(messageId, summary);
        }
      }

      if (!narrative.trim() || !narrative.includes("HEADLINE:")) {
        usedFallback = true;
        onStage?.("Model output unexpected; using structured fallback…");
        narrative = fallbackNarrative(headline, categories, suggestions);
      }
    } catch (err) {
      log.warn("triage LLM failed; using structured fallback", {
        error: String(err),
      });
      usedFallback = true;
      onStage?.("Model unavailable/slow; using structured fallback…");
      narrative = fallbackNarrative(headline, categories, suggestions);
    }

    const cards: TriageCard[] = messages.map((m) => {
      const summary = cardSummaries.get(m.id) ?? `${m.snippet}`.slice(0, 120);
      return {
        messageId: m.id,
        from: m.from,
        subject: m.subject,
        summary,
        category: categoryById[m.id] ?? categorizeMessage(m),
        action: actionById[m.id] ?? baseSuggestionsById.get(m.id)!.action,
        important: Boolean(importantById[m.id]),
      };
    });

    onStage?.("Done.");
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
    };
  }

  async function chat(message: string, onStage?: ProgressFn): Promise<string> {
    const lower = message.toLowerCase();
    const wantOutlook =
      lower.includes("outlook") || lower.includes("work mail");
    const mailbox: MailboxId =
      wantOutlook && (mail.outlook || config.MAIL_MODE === "fixture")
        ? "outlook-web"
        : "gmail";

    if (
      /clean|tid(y|ying)|unsub|archive|label/.test(lower) ||
      /summar|inbox|digest|categ|triage|mail|email/.test(lower)
    ) {
      const result = await triageMailbox(mailbox, onStage);
      return [
        result.narrative,
        "",
        "---",
        `Source: ${result.source}`,
        "v1 is read-only: suggestions are not applied.",
      ].join("\n");
    }

    try {
      onStage?.("Thinking with model…");
      const reply = await llm.complete(
        [
          "Read-only personal email helper. Short answers.",
          "Refuse send/delete/archive/label. Use HEADLINE/CATEGORIES/CLEANUP when summarizing.",
        ].join(" "),
        message.slice(0, config.LLM_MAX_INPUT_CHARS),
      );
      onStage?.("Done.");
      return reply;
    } catch (err) {
      onStage?.("Model unavailable/slow.");
      return `Local model timed out or is unavailable (${String(err)}). Try again after Ollama finishes loading, or run a triage request for the structured fallback.`;
    }
  }

  return {
    listInbox,
    suggestCleanup,
    sendMessage,
    triageMailbox,
    chat,
    recordFeedback,
    runTool,
  };
}

export type TriageTools = ReturnType<typeof createTriageTools>;
