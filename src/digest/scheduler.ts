import cron from "node-cron";
import { existsSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import type { AppConfig } from "../config.js";
import type { ProgressFn, TriageCard, TriageTools } from "../agent/triage.js";
import type { GmailTab } from "../mail/types.js";
import { log } from "../logger.js";

export type DigestSummary = {
  savedAt: string;
  headline: string;
  narrative: string;
  usedFallback?: boolean;
  fetchedCount: number;
  tabCounts: Partial<Record<GmailTab, number>>;
  categoryCounts: Record<string, number>;
  deleteCount: number;
  important: { from: string; subject: string; category: string }[];
  markdownPath: string;
};

export type DigestScheduler = {
  stop: () => void;
  runNow: (onStage?: ProgressFn) => Promise<{
    text: string;
    summary: DigestSummary;
    cards: TriageCard[];
  }>;
  getLatest: () => DigestSummary | null;
};

function buildSummary(
  result: Awaited<ReturnType<TriageTools["triageMailbox"]>>,
  savedAt: string,
  markdownPath: string,
): DigestSummary {
  const categoryCounts: Record<string, number> = {};
  for (const c of result.cards) {
    categoryCounts[c.category] = (categoryCounts[c.category] || 0) + 1;
  }
  const important = result.cards
    .filter(
      (c) =>
        c.important ||
        c.category === "Personal" ||
        c.category === "Receipts",
    )
    .slice(0, 8)
    .map((c) => ({
      from: c.from,
      subject: c.subject,
      category: c.category,
    }));
  return {
    savedAt,
    headline: result.headline,
    narrative: result.narrative,
    usedFallback: result.usedFallback,
    fetchedCount: result.cards.length,
    tabCounts: result.tabCounts || {},
    categoryCounts,
    deleteCount: result.cards.filter((c) => c.category === "Delete").length,
    important,
    markdownPath,
  };
}

export function startDigestScheduler(
  config: AppConfig,
  triage: TriageTools,
): DigestScheduler {
  const digestDir = join(config.stateDir, "digests");
  mkdirSync(digestDir, { recursive: true });
  const latestJsonPath = join(digestDir, "latest.json");
  let running = false;

  function getLatest(): DigestSummary | null {
    if (!existsSync(latestJsonPath)) return null;
    try {
      return JSON.parse(readFileSync(latestJsonPath, "utf8")) as DigestSummary;
    } catch {
      return null;
    }
  }

  async function runNow(onStage?: ProgressFn) {
    if (running) {
      const msg =
        "Digest already running (local models are slow). Wait for the current job to finish.";
      log.warn(msg);
      const existing = getLatest();
      return {
        text: msg,
        summary:
          existing ||
          ({
            savedAt: new Date().toISOString(),
            headline: msg,
            narrative: msg,
            fetchedCount: 0,
            tabCounts: {},
            categoryCounts: {},
            deleteCount: 0,
            important: [],
            markdownPath: "state/digests/latest.md",
          } satisfies DigestSummary),
        cards: [],
      };
    }
    running = true;
    const started = Date.now();
    onStage?.({
      label: "Starting digest…",
      phase: "fetch",
      current: 0,
      total: 0,
      percent: 0,
      etaSeconds: null,
    });
    log.info("morning digest starting (may be slow on CPU)");
    try {
      // triageMailbox persists the board (source of truth) as a side effect.
      const result = await triage.triageMailbox("gmail", onStage);
      onStage?.({
        label: "Saving digest…",
        phase: "save",
        current: result.cards.length,
        total: result.cards.length,
        percent: 95,
        etaSeconds: 1,
        cards: result.cards,
      });
      const stamp = new Date().toISOString().replace(/[:.]/g, "-");
      const body = [
        `# Morning digest (${stamp})`,
        "",
        result.headline,
        result.usedFallback
          ? "_Note: used structured fallback (model slow/unavailable)._"
          : "",
        "",
        result.narrative,
        "",
        "## Suggestions (not applied)",
        ...result.suggestions.map(
          (s) => `- ${s.messageId}: ${s.action} — ${s.reason}`,
        ),
        "",
        `ElapsedMs: ${Date.now() - started}`,
        "",
      ]
        .filter((line) => line !== "")
        .join("\n");
      const mdPath = join(digestDir, `${stamp}.md`);
      writeFileSync(mdPath, body, "utf8");
      writeFileSync(join(digestDir, "latest.md"), body, "utf8");
      const summary = buildSummary(
        result,
        new Date().toISOString(),
        "state/digests/latest.md",
      );
      writeFileSync(latestJsonPath, JSON.stringify(summary, null, 2), "utf8");
      log.info("morning digest saved", {
        path: "state/digests/latest.md",
        elapsedMs: Date.now() - started,
        usedFallback: Boolean(result.usedFallback),
        fetchedCount: summary.fetchedCount,
        deleteCount: summary.deleteCount,
      });
      onStage?.({
        label: "Done.",
        phase: "done",
        current: result.cards.length,
        total: result.cards.length,
        percent: 100,
        etaSeconds: 0,
        cards: result.cards,
      });
      return { text: body, summary, cards: result.cards };
    } catch (err) {
      onStage?.({
        label: "Digest failed.",
        phase: "error",
        current: 0,
        total: 0,
        percent: 100,
        etaSeconds: null,
      });
      const stamp = new Date().toISOString().replace(/[:.]/g, "-");
      const body = [
        `# Morning digest FAILED (${stamp})`,
        "",
        String(err),
        "",
        "The job will try again on the next schedule. Local CPU models can take several minutes.",
        "",
      ].join("\n");
      writeFileSync(join(digestDir, `failed-${stamp}.md`), body, "utf8");
      log.error("digest failed; wrote failure note", { error: String(err) });
      throw err;
    } finally {
      running = false;
    }
  }

  let task: cron.ScheduledTask | null = null;
  if (config.DIGEST_ENABLED) {
    if (!cron.validate(config.DIGEST_CRON)) {
      log.warn("invalid DIGEST_CRON; digest schedule disabled", {
        cron: config.DIGEST_CRON,
      });
    } else {
      task = cron.schedule(
        config.DIGEST_CRON,
        () => {
          runNow().catch((err) =>
            log.error("digest schedule tick failed", { error: String(err) }),
          );
        },
        { timezone: config.TZ },
      );
      log.info("digest schedule armed", {
        cron: config.DIGEST_CRON,
        tz: config.TZ,
      });
    }
  }

  return {
    stop() {
      task?.stop();
    },
    runNow,
    getLatest,
  };
}
