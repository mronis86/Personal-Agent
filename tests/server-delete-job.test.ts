import { describe, expect, it } from "vitest";
import { createServer } from "node:http";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../src/config.js";
import { createMailServices } from "../src/mail/index.js";
import { createHeuristicLlm } from "../src/llm/client.js";
import { createTriageTools } from "../src/agent/triage.js";
import { startDigestScheduler } from "../src/digest/scheduler.js";
import { createMailActions } from "../src/mail/actions.js";
import { createAppServer } from "../src/server/app.js";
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

describe("server-side delete job", () => {
  it("keeps trashing after the start request ends, without a client poller", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "pa-del-job-"));
    const config = loadConfig({
      AUTH_TOKEN: "test-token-1234",
      MAIL_MODE: "fixture",
      DATA_DIR: dataDir,
      DIGEST_ENABLED: "false",
      ALLOW_WRITE_ACTIONS: "true",
      WRITE_DRY_RUN: "true",
      MAIL_SCOPE: "all",
    } as NodeJS.ProcessEnv);
    const mail = createMailServices(config);
    const triage = createTriageTools(mail, config, createHeuristicLlm());
    const digest = startDigestScheduler(config, triage);
    const actions = delayActions(createMailActions(config, mail), 40);
    const server = createAppServer({ config, mail, triage, digest, actions });
    const port = await listen(server);
    const cookie = cookieHeader(config.AUTH_TOKEN);

    try {
      const triageRes = await triage.triageMailbox("gmail", undefined, {
        scope: "all",
      });
      const victims = triageRes.cards.filter((c) => c.category === "Delete");
      expect(victims.length).toBeGreaterThanOrEqual(6);
      const selected = victims.slice(0, 6);
      const beforeInbox = (
        await mail.gmail.listMessages({ limit: 100, scope: "all" })
      ).messages.length;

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
      expect(startRes.status).toBe(200);
      const startBody = (await startRes.json()) as { taskId: string };
      expect(startBody.taskId).toBeTruthy();

      // Simulate a closed browser: do not poll the task. The job must continue.
      await new Promise((r) => setTimeout(r, 900));
      const midBoard = await fetch(`http://127.0.0.1:${port}/api/board`, {
        headers: { cookie },
      });
      const midJson = (await midBoard.json()) as {
        cards: { messageId: string }[];
      };
      const remainingSelected = selected.filter((c) =>
        midJson.cards.some((card) => card.messageId === c.messageId),
      );
      expect(remainingSelected.length).toBeLessThan(selected.length);
      expect(remainingSelected.length).toBeGreaterThan(0);

      const deadline = Date.now() + 8000;
      let doneJob: {
        done: boolean;
        progress?: { current: number; total: number; phase?: string };
        result?: {
          okCount: number;
          total: number;
          removedIds: string[];
          dryRun: boolean;
          cards: { messageId: string }[];
        };
      } | null = null;
      while (Date.now() < deadline) {
        const jobRes = await fetch(
          `http://127.0.0.1:${port}/api/mail/delete-job`,
          { headers: { cookie } },
        );
        const jobJson = (await jobRes.json()) as { job: typeof doneJob };
        if (jobJson.job?.done) {
          doneJob = jobJson.job;
          break;
        }
        await new Promise((r) => setTimeout(r, 40));
      }

      expect(doneJob?.done).toBe(true);
      expect(doneJob?.progress?.phase).toBe("delete");
      expect(doneJob?.progress?.total).toBe(6);
      expect(doneJob?.progress?.current).toBe(6);
      expect(doneJob?.result?.okCount).toBe(6);
      expect(doneJob?.result?.total).toBe(6);
      expect(doneJob?.result?.dryRun).toBe(true);
      expect(new Set(doneJob?.result?.removedIds)).toEqual(
        new Set(selected.map((c) => c.messageId)),
      );

      const afterBoard = triage.getLatestBoard();
      for (const victim of selected) {
        expect(
          afterBoard?.cards.some((c) => c.messageId === victim.messageId),
        ).toBe(false);
      }

      const afterInbox = (
        await mail.gmail.listMessages({ limit: 100, scope: "all" })
      ).messages.length;
      expect(afterInbox).toBe(beforeInbox);
    } finally {
      await closeServer(server);
    }
  });

  it("reports Deleting n of N progress counts while the job runs", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "pa-del-prog-job-"));
    const config = loadConfig({
      AUTH_TOKEN: "test-token-1234",
      MAIL_MODE: "fixture",
      DATA_DIR: dataDir,
      DIGEST_ENABLED: "false",
      ALLOW_WRITE_ACTIONS: "true",
      WRITE_DRY_RUN: "true",
      MAIL_SCOPE: "all",
    } as NodeJS.ProcessEnv);
    const mail = createMailServices(config);
    const triage = createTriageTools(mail, config, createHeuristicLlm());
    const digest = startDigestScheduler(config, triage);
    const actions = delayActions(createMailActions(config, mail), 35);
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

      const seen = new Set<number>();
      const deadline = Date.now() + 8000;
      let finished = false;
      while (Date.now() < deadline) {
        const taskRes = await fetch(
          `http://127.0.0.1:${port}/api/tasks/${encodeURIComponent(taskId)}`,
          { headers: { cookie } },
        );
        const task = (await taskRes.json()) as {
          done: boolean;
          progress?: { current: number; total: number; phase: string };
        };
        expect(task.progress?.phase).toBe("delete");
        expect(task.progress?.total).toBe(5);
        if (typeof task.progress?.current === "number") {
          seen.add(task.progress.current);
        }
        if (task.done) {
          finished = true;
          expect(task.progress?.current).toBe(5);
          break;
        }
        await new Promise((r) => setTimeout(r, 20));
      }

      expect(finished).toBe(true);
      expect(seen.has(0) || seen.has(1)).toBe(true);
      expect([...seen].some((n) => n > 0 && n < 5)).toBe(true);
      expect(seen.has(5)).toBe(true);
    } finally {
      await closeServer(server);
    }
  });

  it("does not start a delete job when writes are off", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "pa-del-off-"));
    const config = loadConfig({
      AUTH_TOKEN: "test-token-1234",
      MAIL_MODE: "fixture",
      DATA_DIR: dataDir,
      DIGEST_ENABLED: "false",
      ALLOW_WRITE_ACTIONS: "false",
      MAIL_SCOPE: "all",
    } as NodeJS.ProcessEnv);
    const mail = createMailServices(config);
    const triage = createTriageTools(mail, config, createHeuristicLlm());
    const digest = startDigestScheduler(config, triage);
    const actions = createMailActions(config, mail);
    const server = createAppServer({ config, mail, triage, digest, actions });
    const port = await listen(server);
    const cookie = cookieHeader(config.AUTH_TOKEN);

    try {
      const triageRes = await triage.triageMailbox("gmail", undefined, {
        scope: "all",
      });
      const victim = triageRes.cards.find((c) => c.category === "Delete");
      expect(victim).toBeTruthy();
      const before = triage.getLatestBoard()!.cards.length;

      const startRes = await fetch(
        `http://127.0.0.1:${port}/api/mail/delete-async`,
        {
          method: "POST",
          headers: { "content-type": "application/json", cookie },
          body: JSON.stringify({
            items: [
              {
                messageId: victim!.messageId,
                sender: victim!.from,
                subject: victim!.subject,
              },
            ],
          }),
        },
      );
      expect(startRes.status).toBe(403);
      const body = (await startRes.json()) as { error: string };
      expect(body.error).toMatch(/Write actions are disabled/);

      const jobRes = await fetch(`http://127.0.0.1:${port}/api/mail/delete-job`, {
        headers: { cookie },
      });
      const jobJson = (await jobRes.json()) as { job: unknown };
      expect(jobJson.job).toBeNull();
      expect(triage.getLatestBoard()!.cards.length).toBe(before);
    } finally {
      await closeServer(server);
    }
  });

  it("refuses triage while a delete job is running, and delete while triage is running", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "pa-del-overlap-"));
    const config = loadConfig({
      AUTH_TOKEN: "test-token-1234",
      MAIL_MODE: "fixture",
      DATA_DIR: dataDir,
      DIGEST_ENABLED: "false",
      ALLOW_WRITE_ACTIONS: "true",
      WRITE_DRY_RUN: "true",
      MAIL_SCOPE: "all",
    } as NodeJS.ProcessEnv);
    const mail = createMailServices(config);
    const triage = createTriageTools(mail, config, createHeuristicLlm());
    const digest = startDigestScheduler(config, triage);
    const actions = delayActions(createMailActions(config, mail), 80);
    const server = createAppServer({ config, mail, triage, digest, actions });
    const port = await listen(server);
    const cookie = cookieHeader(config.AUTH_TOKEN);

    try {
      const triageRes = await triage.triageMailbox("gmail", undefined, {
        scope: "all",
      });
      const selected = triageRes.cards
        .filter((c) => c.category === "Delete")
        .slice(0, 3);
      expect(selected.length).toBe(3);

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
      expect(startRes.status).toBe(200);

      const triageDuringDelete = await fetch(
        `http://127.0.0.1:${port}/api/triage-async`,
        {
          method: "POST",
          headers: { "content-type": "application/json", cookie },
          body: JSON.stringify({ scope: "all", accumulate: true }),
        },
      );
      expect(triageDuringDelete.status).toBe(409);
      const triageBody = (await triageDuringDelete.json()) as { error: string };
      expect(triageBody.error).toMatch(/delete job is running/i);

      const deadline = Date.now() + 8000;
      while (Date.now() < deadline) {
        const jobRes = await fetch(
          `http://127.0.0.1:${port}/api/mail/delete-job`,
          { headers: { cookie } },
        );
        const jobJson = (await jobRes.json()) as {
          job: { done?: boolean } | null;
        };
        if (jobJson.job?.done) break;
        await new Promise((r) => setTimeout(r, 40));
      }

      const triageStart = await fetch(
        `http://127.0.0.1:${port}/api/triage-async`,
        {
          method: "POST",
          headers: { "content-type": "application/json", cookie },
          body: JSON.stringify({ scope: "all" }),
        },
      );
      expect(triageStart.status).toBe(200);

      const deleteDuringTriage = await fetch(
        `http://127.0.0.1:${port}/api/mail/delete-async`,
        {
          method: "POST",
          headers: { "content-type": "application/json", cookie },
          body: JSON.stringify({
            items: [
              {
                messageId: selected[0]!.messageId,
                sender: selected[0]!.from,
                subject: selected[0]!.subject,
              },
            ],
          }),
        },
      );
      expect(deleteDuringTriage.status).toBe(409);
      const deleteBody = (await deleteDuringTriage.json()) as { error: string };
      expect(deleteBody.error).toMatch(/triage\/sort/i);
    } finally {
      await closeServer(server);
    }
  });
});
