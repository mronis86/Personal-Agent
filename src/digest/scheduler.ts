import cron from "node-cron";
import { writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import type { AppConfig } from "../config.js";
import type { TriageTools } from "../agent/triage.js";
import { log } from "../logger.js";

export type DigestScheduler = {
  stop: () => void;
  runNow: (onStage?: (stage: string) => void) => Promise<string>;
};

export function startDigestScheduler(
  config: AppConfig,
  triage: TriageTools,
): DigestScheduler {
  const digestDir = join(config.stateDir, "digests");
  mkdirSync(digestDir, { recursive: true });
  let running = false;

  async function runNow(onStage?: (stage: string) => void): Promise<string> {
    if (running) {
      const msg =
        "Digest already running (local models are slow). Wait for the current job to finish.";
      log.warn(msg);
      return msg;
    }
    running = true;
    const started = Date.now();
    onStage?.("Starting digest…");
    log.info("morning digest starting (may be slow on CPU)");
    try {
      const result = await triage.triageMailbox("gmail", onStage);
      onStage?.("Saving digest…");
      const stamp = new Date().toISOString().replace(/[:.]/g, "-");
      const body = [
        `# Morning digest (${stamp})`,
        "",
        result.headline,
        result.usedFallback ? "_Note: used structured fallback (model slow/unavailable)._" : "",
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
      const path = join(digestDir, `${stamp}.md`);
      writeFileSync(path, body, "utf8");
      writeFileSync(join(digestDir, "latest.md"), body, "utf8");
      log.info("morning digest saved", {
        path: "state/digests/latest.md",
        elapsedMs: Date.now() - started,
        usedFallback: Boolean(result.usedFallback),
      });
      onStage?.("Done.");
      return body;
    } catch (err) {
      const stamp = new Date().toISOString().replace(/[:.]/g, "-");
      onStage?.("Digest failed.");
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
          // Fire-and-forget; overlap guarded inside runNow for slow Ollama runs.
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
  };
}
