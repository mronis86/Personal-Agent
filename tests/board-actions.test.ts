import { describe, expect, it } from "vitest";
import { createServer } from "node:http";
import { mkdtempSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../src/config.js";
import { createMailServices } from "../src/mail/index.js";
import { createHeuristicLlm } from "../src/llm/client.js";
import { createTriageTools } from "../src/agent/triage.js";
import { startDigestScheduler } from "../src/digest/scheduler.js";
import { createMailActions } from "../src/mail/actions.js";
import { createAppServer } from "../src/server/app.js";

async function listen(server: ReturnType<typeof createServer>) {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("no port");
  return addr.port;
}

function cookieHeader(token: string) {
  return `pa_token=${encodeURIComponent(token)}`;
}

describe("board actions stay in sync", () => {
  it("delete removes card from persisted board and suppresses re-triage", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "pa-board-act-"));
    const config = loadConfig({
      AUTH_TOKEN: "test-token-1234",
      MAIL_MODE: "fixture",
      DATA_DIR: dataDir,
      DIGEST_ENABLED: "false",
      ALLOW_WRITE_ACTIONS: "true",
      WRITE_DRY_RUN: "false",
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
      const beforeCount = triage.getLatestBoard()!.cards.length;

      const delRes = await fetch(`http://127.0.0.1:${port}/api/mail/delete`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          cookie,
        },
        body: JSON.stringify({
          items: [
            {
              messageId: victim!.messageId,
              sender: victim!.from,
              subject: victim!.subject,
            },
          ],
        }),
      });
      expect(delRes.status).toBe(200);
      const delBody = (await delRes.json()) as {
        ok: boolean;
        removedIds: string[];
        cards: { messageId: string }[];
        dryRun?: boolean;
      };
      expect(delBody.ok).toBe(true);
      expect(delBody.removedIds).toContain(victim!.messageId);
      expect(delBody.cards.some((c) => c.messageId === victim!.messageId)).toBe(
        false,
      );

      const boardFile = join(config.stateDir, "latest-board.json");
      expect(existsSync(boardFile)).toBe(true);
      const saved = JSON.parse(readFileSync(boardFile, "utf8"));
      expect(saved.cards.length).toBe(beforeCount - 1);
      expect(
        saved.cards.some((c: { messageId: string }) => c.messageId === victim!.messageId),
      ).toBe(false);

      const boardApi = await fetch(`http://127.0.0.1:${port}/api/board`, {
        headers: { cookie },
      });
      const boardJson = (await boardApi.json()) as {
        cards: { messageId: string }[];
      };
      expect(
        boardJson.cards.some((c) => c.messageId === victim!.messageId),
      ).toBe(false);

      // Second delete is idempotent.
      const again = await fetch(`http://127.0.0.1:${port}/api/mail/delete`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          cookie,
        },
        body: JSON.stringify({
          items: [
            {
              messageId: victim!.messageId,
              sender: victim!.from,
              subject: victim!.subject,
            },
          ],
        }),
      });
      expect(again.status).toBe(200);
      const againBody = (await again.json()) as {
        results: Array<{ ok: boolean; alreadyTrashed?: boolean }>;
      };
      expect(againBody.results[0]?.ok).toBe(true);

      // Re-triage must not resurrect a successfully trashed message.
      const againTriage = await triage.triageMailbox("gmail", undefined, {
        scope: "all",
      });
      expect(
        againTriage.cards.some((c) => c.messageId === victim!.messageId),
      ).toBe(false);
    } finally {
      await new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve())),
      );
    }
  });

  it("keep patches persisted board immediately", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "pa-keep-"));
    const config = loadConfig({
      AUTH_TOKEN: "test-token-1234",
      MAIL_MODE: "fixture",
      DATA_DIR: dataDir,
      DIGEST_ENABLED: "false",
      ALLOW_WRITE_ACTIONS: "true",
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

      const keepRes = await fetch(`http://127.0.0.1:${port}/api/mail/keep`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          cookie,
        },
        body: JSON.stringify({
          messageId: victim!.messageId,
          sender: victim!.from,
          subject: victim!.subject,
          originalCategory: "Delete",
          originalAction: "delete",
        }),
      });
      expect(keepRes.status).toBe(200);
      const keepBody = (await keepRes.json()) as {
        ok: boolean;
        cards: Array<{ messageId: string; category: string; action: string }>;
      };
      expect(keepBody.ok).toBe(true);
      const patched = keepBody.cards.find(
        (c) => c.messageId === victim!.messageId,
      );
      expect(patched?.category).toBe("Other");
      expect(patched?.action).toBe("keep");

      const reloaded = triage.getLatestBoard();
      const saved = reloaded?.cards.find((c) => c.messageId === victim!.messageId);
      expect(saved?.action).toBe("keep");
      expect(saved?.category).toBe("Other");
    } finally {
      await new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve())),
      );
    }
  });

  it("dry-run delete still removes board card and shows dryRun flag", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "pa-dry-"));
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
      const beforeInbox = (
        await mail.gmail.listMessages({ limit: 100, scope: "all" })
      ).messages.length;

      const delRes = await fetch(`http://127.0.0.1:${port}/api/mail/delete`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          cookie,
        },
        body: JSON.stringify({
          items: [
            {
              messageId: victim!.messageId,
              sender: victim!.from,
              subject: victim!.subject,
            },
          ],
        }),
      });
      const delBody = (await delRes.json()) as {
        dryRun: boolean;
        cards: { messageId: string }[];
      };
      expect(delBody.dryRun).toBe(true);
      expect(
        delBody.cards.some((c) => c.messageId === victim!.messageId),
      ).toBe(false);

      // IMAP/fixture inbox unchanged under dry-run.
      const afterInbox = (
        await mail.gmail.listMessages({ limit: 100, scope: "all" })
      ).messages.length;
      expect(afterInbox).toBe(beforeInbox);

      // Audit suppression still hides the card on re-triage.
      const again = await triage.triageMailbox("gmail", undefined, {
        scope: "all",
      });
      expect(again.cards.some((c) => c.messageId === victim!.messageId)).toBe(
        false,
      );
    } finally {
      await new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve())),
      );
    }
  });
});

describe("frontend delete helpers", () => {
  it("app.js updates allCards after delete and calls ensureEmptyPlaceholders with ids", () => {
    const src = readFileSync(join(process.cwd(), "public/app.js"), "utf8");
    expect(src).toMatch(/function showToast\(/);
    expect(src).toMatch(/actionInFlight/);
    // Regression: bare ensureEmptyPlaceholders() threw and aborted success path.
    expect(src).not.toMatch(/ensureEmptyPlaceholders\(\s*\)/);
    expect(src).toMatch(/applyServerCards\(result\.cards\)/);
    expect(src).toMatch(/removedIds/);
  });
});
