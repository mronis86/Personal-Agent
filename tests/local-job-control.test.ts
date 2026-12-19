import { describe, expect, it } from "vitest";
import { createServer } from "node:http";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../src/config.js";
import { createMailServices } from "../src/mail/index.js";
import { createHeuristicLlm } from "../src/llm/client.js";
import { createTriageTools } from "../src/agent/triage.js";
import { startDigestScheduler } from "../src/digest/scheduler.js";
import { createMailActions } from "../src/mail/actions.js";
import { createAppServer } from "../src/server/app.js";
import type { LlmClient } from "../src/llm/client.js";
import type { MailActions } from "../src/mail/actions.js";

async function listen(server: ReturnType<typeof createServer>) {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("no port");
  return addr.port;
}

function cookieHeader(token: string) {
  return `pa_token=${encodeURIComponent(token)}`;
}

async function closeServer(server: ReturnType<typeof createServer>) {
  await new Promise<void>((resolve, reject) =>
    server.close((err) => (err ? reject(err) : resolve())),
  );
}

function delayLlm(inner: LlmClient, ms: number): LlmClient {
  return {
    async complete(system, user) {
      await new Promise((r) => setTimeout(r, ms));
      return inner.complete(system, user);
    },
  };
}

function delayActions(actions: MailActions, ms: number): MailActions {
  const original = actions.deleteMessages.bind(actions);
  return {
    ...actions,
    async deleteMessages(items, opts) {
      await new Promise((r) => setTimeout(r, ms));
      return original(items, opts);
    },
  };
}

function fixtureConfig(dataDir: string, extra: Record<string, string> = {}) {
  return loadConfig({
    AUTH_TOKEN: "test-token-1234",
    MAIL_MODE: "fixture",
    DATA_DIR: dataDir,
    DIGEST_ENABLED: "false",
    MAIL_SCOPE: "all",
    ...extra,
  } as NodeJS.ProcessEnv);
}

async function waitForCurrentJob(
  port: number,
  cookie: string,
  pred: (job: { done?: boolean; taskId?: string } | null) => boolean,
  timeoutMs = 8000,
) {
  const deadline = Date.now() + timeoutMs;
  let last: { done?: boolean; taskId?: string; kind?: string } | null = null;
  while (Date.now() < deadline) {
    const res = await fetch(`http://127.0.0.1:${port}/api/jobs/current`, {
      headers: { cookie },
    });
    const json = (await res.json()) as { job: typeof last };
    last = json.job;
    if (pred(last)) return last;
    await new Promise((r) => setTimeout(r, 40));
  }
  throw new Error(`job wait timed out: ${JSON.stringify(last)}`);
}

describe("local job control window", () => {
  it("keeps triage running with no client poller and finds it on reconnect", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "pa-job-triage-"));
    const config = fixtureConfig(dataDir);
    const mail = createMailServices(config);
    const triage = createTriageTools(
      mail,
      config,
      delayLlm(createHeuristicLlm(), 120),
    );
    const digest = startDigestScheduler(config, triage);
    const actions = createMailActions(config, mail);
    const server = createAppServer({ config, mail, triage, digest, actions });
    const port = await listen(server);
    const cookie = cookieHeader(config.AUTH_TOKEN);

    try {
      const startRes = await fetch(`http://127.0.0.1:${port}/api/triage-async`, {
        method: "POST",
        headers: { "content-type": "application/json", cookie },
        body: JSON.stringify({ scope: "all" }),
      });
      expect(startRes.status).toBe(200);
      const { taskId } = (await startRes.json()) as { taskId: string };
      expect(taskId).toBeTruthy();

      // Closed tab / no poller: the server job must keep going.
      await new Promise((r) => setTimeout(r, 180));

      const reconnect = await fetch(`http://127.0.0.1:${port}/api/jobs/current`, {
        headers: { cookie },
      });
      const reconnectJson = (await reconnect.json()) as {
        job: {
          taskId: string;
          done: boolean;
          kind: string;
          progress?: { current: number; total: number };
          cards?: unknown[];
        } | null;
      };
      expect(reconnectJson.job?.taskId).toBe(taskId);
      expect(reconnectJson.job?.kind).toBe("triage");
      expect(reconnectJson.job?.done).toBe(false);

      const boardRes = await fetch(`http://127.0.0.1:${port}/api/board`, {
        headers: { cookie },
      });
      const board = (await boardRes.json()) as { cards: unknown[] };
      expect(Array.isArray(board.cards)).toBe(true);

      const done = await waitForCurrentJob(port, cookie, (job) =>
        Boolean(job?.done),
      );
      expect(done?.taskId).toBe(taskId);
      expect(triage.getLatestBoard()?.cards.length).toBeGreaterThan(0);
    } finally {
      await closeServer(server);
    }
  });

  it("does not cancel a running job when the client stops watching", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "pa-job-nocancel-"));
    const config = fixtureConfig(dataDir, {
      ALLOW_WRITE_ACTIONS: "true",
      WRITE_DRY_RUN: "true",
    });
    const mail = createMailServices(config);
    const triage = createTriageTools(mail, config, createHeuristicLlm());
    const digest = startDigestScheduler(config, triage);
    const actions = delayActions(createMailActions(config, mail), 50);
    const server = createAppServer({ config, mail, triage, digest, actions });
    const port = await listen(server);
    const cookie = cookieHeader(config.AUTH_TOKEN);

    try {
      const triageRes = await triage.triageMailbox("gmail", undefined, {
        scope: "all",
      });
      const selected = triageRes.cards
        .filter((c) => c.category === "Delete")
        .slice(0, 5);
      expect(selected.length).toBe(5);

      const startRes = await fetch(
        `http://127.0.0.1:${port}/api/mail/delete-async`,
        {
          method: "POST",
          headers: { "content-type": "application/json", cookie },
          body: JSON.stringify({
            items: selected.map((c) => ({
              messageId: c.messageId,
              sender: c.from,
              subject: c.subject,
            })),
          }),
        },
      );
      const { taskId } = (await startRes.json()) as { taskId: string };

      // Simulate a hidden-tab client that gave up polling. The job must continue.
      await new Promise((r) => setTimeout(r, 900));
      const mid = await fetch(`http://127.0.0.1:${port}/api/jobs/current`, {
        headers: { cookie },
      });
      const midJson = (await mid.json()) as {
        job: { taskId: string; done: boolean; progress?: { current: number } };
      };
      expect(midJson.job.taskId).toBe(taskId);
      expect(midJson.job.progress?.current ?? 0).toBeGreaterThan(0);

      const done = await waitForCurrentJob(port, cookie, (job) =>
        Boolean(job?.done),
      );
      expect(done?.taskId).toBe(taskId);
      const after = triage.getLatestBoard();
      for (const victim of selected) {
        expect(after?.cards.some((c) => c.messageId === victim.messageId)).toBe(
          false,
        );
      }
    } finally {
      await closeServer(server);
    }
  });

  it("resumes an unfinished delete job after a server restart", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "pa-job-restart-del-"));
    const config = fixtureConfig(dataDir, {
      ALLOW_WRITE_ACTIONS: "true",
      WRITE_DRY_RUN: "true",
    });
    const mail = createMailServices(config);
    const triage = createTriageTools(mail, config, createHeuristicLlm());
    const digest = startDigestScheduler(config, triage);
    const actions = createMailActions(config, mail);

    const triageRes = await triage.triageMailbox("gmail", undefined, {
      scope: "all",
    });
    const selected = triageRes.cards
      .filter((c) => c.category === "Delete")
      .slice(0, 4);
    expect(selected.length).toBe(4);
    const firstTwo = selected.slice(0, 2);
    for (const card of firstTwo) {
      triage.removeCardsFromBoard([card.messageId]);
    }

    const taskId = "restart-delete-job";
    writeFileSync(
      join(config.stateDir, "current-job.json"),
      JSON.stringify({
        currentId: taskId,
        latestDeleteId: taskId,
        tasks: {
          [taskId]: {
            startedAt: Date.now() - 2000,
            updatedAt: Date.now() - 500,
            stage: "Moving to Trash",
            done: false,
            kind: "delete",
            progress: {
              label: "Moving to Trash",
              phase: "delete",
              current: 2,
              total: 4,
              percent: 50,
              removedIds: firstTwo.map((c) => c.messageId),
            },
            deletePayload: {
              items: selected.map((c) => ({
                messageId: c.messageId,
                sender: c.from,
                subject: c.subject,
              })),
              undoBatchId: "undo-restart",
              nextIndex: 2,
              results: firstTwo.map((c) => ({
                ok: true,
                messageId: c.messageId,
              })),
              removedIds: firstTwo.map((c) => c.messageId),
              dryRun: true,
              undoneAvailable: true,
            },
          },
        },
      }),
    );

    const server = createAppServer({ config, mail, triage, digest, actions });
    const port = await listen(server);
    const cookie = cookieHeader(config.AUTH_TOKEN);

    try {
      const done = await waitForCurrentJob(port, cookie, (job) =>
        Boolean(job?.done),
      );
      expect(done?.taskId).toBe(taskId);
      const after = triage.getLatestBoard();
      for (const victim of selected) {
        expect(after?.cards.some((c) => c.messageId === victim.messageId)).toBe(
          false,
        );
      }
    } finally {
      await closeServer(server);
    }
  });

  it("marks an unfinished triage job interrupted after a server restart", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "pa-job-restart-triage-"));
    const config = fixtureConfig(dataDir);
    const mail = createMailServices(config);
    const triage = createTriageTools(mail, config, createHeuristicLlm());
    const digest = startDigestScheduler(config, triage);
    const actions = createMailActions(config, mail);

    const taskId = "restart-triage-job";
    writeFileSync(
      join(config.stateDir, "current-job.json"),
      JSON.stringify({
        currentId: taskId,
        latestDeleteId: null,
        tasks: {
          [taskId]: {
            startedAt: Date.now() - 4000,
            updatedAt: Date.now() - 1000,
            stage: "Classifying 3/10 emails",
            done: false,
            kind: "triage",
            progress: {
              label: "Classifying 3/10 emails",
              phase: "classify",
              current: 3,
              total: 10,
              percent: 30,
            },
          },
        },
      }),
    );

    const server = createAppServer({ config, mail, triage, digest, actions });
    const port = await listen(server);
    const cookie = cookieHeader(config.AUTH_TOKEN);

    try {
      const res = await fetch(`http://127.0.0.1:${port}/api/jobs/current`, {
        headers: { cookie },
      });
      const json = (await res.json()) as {
        job: {
          taskId: string;
          done: boolean;
          interrupted?: boolean;
          error?: string;
        } | null;
      };
      expect(json.job?.taskId).toBe(taskId);
      expect(json.job?.done).toBe(true);
      expect(json.job?.interrupted).toBe(true);
      expect(json.job?.error).toMatch(/server restarted/i);
    } finally {
      await closeServer(server);
    }
  });

  it("dashboard watches jobs without a client timeout that drops progress", () => {
    const js = readFileSync(join(process.cwd(), "public/app.js"), "utf8");
    expect(js).toMatch(/\/api\/jobs\/current/);
    expect(js).toMatch(/resumeCurrentJobIfAny/);
    expect(js).toMatch(/tryRestoreSession/);
    expect(js).toMatch(/visibilitychange/);
    expect(js).toMatch(/restoreMailboxStatsCache/);
    expect(js).toMatch(/Triage in progress/);
    expect(js).toMatch(/Wait until triage finishes/);
    expect(js).not.toMatch(/Loading next \$\{lim\}/);
    expect(js).not.toMatch(/Request timed out/);
    expect(js).not.toMatch(/Delete is still running on the server/);
  });

  it("keeps classified email counts during summarize so refresh is not 0/N", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "pa-job-summarize-"));
    const config = fixtureConfig(dataDir);
    const mail = createMailServices(config);
    const seen: Array<{ phase?: string; current?: number; total?: number }> = [];
    const triage = createTriageTools(
      mail,
      config,
      delayLlm(createHeuristicLlm(), 40),
    );
    await triage.triageMailbox(
      "gmail",
      (update) => {
        if (update && typeof update === "object") {
          seen.push({
            phase: update.phase,
            current: update.current,
            total: update.total,
          });
        }
      },
      { scope: "all" },
    );
    const summarize = seen.filter((row) => row.phase === "summarize");
    expect(summarize.length).toBeGreaterThan(0);
    for (const row of summarize) {
      expect(row.total).toBeGreaterThan(0);
      expect(row.current).toBe(row.total);
    }
  });
});
