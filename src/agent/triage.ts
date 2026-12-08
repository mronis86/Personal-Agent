import type { AppConfig } from "../config.js";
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

export type TriageResult = {
  mailbox: MailboxId;
  headline: string;
  categories: Record<string, string[]>;
  suggestions: CleanupSuggestion[];
  narrative: string;
  messages: MessageSummary[];
  source: string;
  usedFallback?: boolean;
};

const TRIAGE_SYSTEM = [
  "You summarize personal email. Read-only.",
  "Reply with exactly this shape:",
  "HEADLINE: <one short line>",
  "CATEGORIES:",
  "- Personal: ...",
  "- Receipts: ...",
  "- Promos: ...",
  "- Other: ...",
  "CLEANUP (suggestions only):",
  "- ...",
  "Rules: short bullets, no fluff, never claim you sent/archived/labeled/deleted.",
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
  ): Promise<TriageResult> {
    log.info("triage start", { mailbox, batch: config.MAIL_BATCH_SIZE });
    const listed = await runTool(listInbox, {
      mailbox,
      limit: config.MAIL_BATCH_SIZE,
    });
    if (!listed.ok) {
      throw new Error(listed.error || "list_inbox failed");
    }
    const messages = (listed.data as { messages: MessageSummary[] }).messages;
    const suggestions = heuristicCleanup(messages);
    const categories = categorize(messages);
    const unread = messages.filter((m) => m.unread).length;
    const headline = `${messages.length} msgs, ${unread} unread (${mailbox})`;
    const catalog = compactCatalog(categories);
    const suggestionText = suggestions
      .slice(0, 10)
      .map((s) => `- ${s.action}: ${s.reason}`)
      .join("\n");

    let narrative: string;
    let usedFallback = false;
    try {
      narrative = await llm.complete(
        TRIAGE_SYSTEM,
        `Inbox batch (already categorized).\n${headline}\n${catalog}\nSuggestions:\n${suggestionText}`,
      );
      if (!narrative.trim()) {
        usedFallback = true;
        narrative = fallbackNarrative(headline, categories, suggestions);
      }
    } catch (err) {
      log.warn("triage LLM failed; using structured fallback", {
        error: String(err),
      });
      usedFallback = true;
      narrative = fallbackNarrative(headline, categories, suggestions);
    }

    return {
      mailbox,
      headline,
      categories,
      suggestions,
      narrative,
      messages,
      source: mail.get(mailbox).label,
      usedFallback,
    };
  }

  async function chat(message: string): Promise<string> {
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
      const result = await triageMailbox(mailbox);
      return [
        result.narrative,
        "",
        "---",
        `Source: ${result.source}`,
        "v1 is read-only: suggestions are not applied.",
      ].join("\n");
    }

    try {
      return await llm.complete(
        [
          "Read-only personal email helper. Short answers.",
          "Refuse send/delete/archive/label. Use HEADLINE/CATEGORIES/CLEANUP when summarizing.",
        ].join(" "),
        message.slice(0, config.LLM_MAX_INPUT_CHARS),
      );
    } catch (err) {
      return `Local model timed out or is unavailable (${String(err)}). Try again after Ollama finishes loading, or run a triage request for the structured fallback.`;
    }
  }

  return {
    listInbox,
    suggestCleanup,
    sendMessage,
    triageMailbox,
    chat,
    runTool,
  };
}

export type TriageTools = ReturnType<typeof createTriageTools>;
