import { describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../src/config.js";
import { createMailServices } from "../src/mail/index.js";
import { createMailActions } from "../src/mail/actions.js";
import { createHeuristicLlm } from "../src/llm/client.js";
import { createTriageTools } from "../src/agent/triage.js";
import { FIXTURES } from "../src/mail/fixtures.js";

describe("fixture board diversity + gated deletes", () => {
  it("has ~30 fixtures and classifies into all columns including Delete", async () => {
    expect(FIXTURES.length).toBeGreaterThanOrEqual(28);

    const dataDir = mkdtempSync(join(tmpdir(), "pa-del-"));
    const config = loadConfig({
      AUTH_TOKEN: "test-token-1234",
      MAIL_MODE: "fixture",
      LLM_API_KEY: "ollama",
      LLM_BASE_URL: "http://127.0.0.1:9/v1",
      DATA_DIR: dataDir,
      DIGEST_ENABLED: "false",
      MAIL_BATCH_SIZE: "5",
      MAIL_FETCH_LIMIT: "5",
      ALLOW_WRITE_ACTIONS: "false",
    } as NodeJS.ProcessEnv);

    const mail = createMailServices(config);
    const triage = createTriageTools(mail, config, createHeuristicLlm());
    const result = await triage.triageMailbox("gmail", undefined, {
      scope: "all",
    });

    expect(result.cards.length).toBeGreaterThanOrEqual(28);
    expect((result.tabCounts?.Primary ?? 0) > 0).toBe(true);
    expect((result.tabCounts?.Promotions ?? 0) > 0).toBe(true);
    expect((result.tabCounts?.Social ?? 0) > 0).toBe(true);
    expect((result.tabCounts?.Updates ?? 0) > 0).toBe(true);

    // Board is Keep vs Delete, but cards still carry heuristic category labels.
    const cats = new Set(result.cards.map((c) => c.category));
    expect(cats.has("Delete")).toBe(true);
    expect(
      ["Personal", "Receipts", "Other", "Updates"].some((c) => cats.has(c as any)),
    ).toBe(true);

    const deletes = result.cards.filter((c) => c.category === "Delete");
    // Intentionally junk fixtures (expired sales, spam, stale digests, etc.)
    // are heuristic-driven (≥8), not LLM-dependent.
    expect(deletes.length).toBeGreaterThanOrEqual(8);
    for (const d of deletes) {
      expect(d.action).toBe("delete");
      expect(d.deleteReason).toBeTruthy();
      expect((d.deleteConfidence ?? 0) >= 0.8).toBe(true);
    }

    // Borderline / protected should never land in Delete.
    const protectedIds = [
      "msg_fixture_001", // personal hike
      "msg_fixture_002", // personal review ask
      "msg_fixture_005", // receipt
      "msg_fixture_008", // bank alert
      "msg_fixture_009", // calendar invite
      "msg_fixture_010", // recruiter
      "msg_fixture_011", // first-contact person
    ];
    const deleteIds = new Set(deletes.map((d) => d.messageId));
    for (const id of protectedIds) {
      expect(deleteIds.has(id)).toBe(false);
    }
  });

  it("blocks trash when ALLOW_WRITE_ACTIONS=false and simulates when enabled", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "pa-write-"));
    const blocked = loadConfig({
      AUTH_TOKEN: "test-token-1234",
      MAIL_MODE: "fixture",
      DATA_DIR: dataDir,
      ALLOW_WRITE_ACTIONS: "false",
    } as NodeJS.ProcessEnv);
    const mail = createMailServices(blocked);
    const actionsBlocked = createMailActions(blocked, mail);
    const denied = await actionsBlocked.deleteMessages([
      {
        messageId: "msg_fixture_017",
        sender: "MegaMart Deals <noreply@megamart-promo.example>",
        subject: "EXPIRED",
      },
    ]);
    expect(denied.ok).toBe(false);

    const enabledDir = mkdtempSync(join(tmpdir(), "pa-write-on-"));
    const enabled = loadConfig({
      AUTH_TOKEN: "test-token-1234",
      MAIL_MODE: "fixture",
      DATA_DIR: enabledDir,
      ALLOW_WRITE_ACTIONS: "true",
      WRITE_DRY_RUN: "false",
    } as NodeJS.ProcessEnv);
    const mailOn = createMailServices(enabled);
    const actionsOn = createMailActions(enabled, mailOn);
    const before = (
      await mailOn.gmail.listMessages({
        limit: 50,
        scope: "all",
      })
    ).messages;
    const del = await actionsOn.deleteMessages([
      {
        messageId: "msg_fixture_017",
        sender: "MegaMart Deals <noreply@megamart-promo.example>",
        subject: "EXPIRED",
      },
    ]);
    expect(del.ok).toBe(true);
    expect(del.results[0]?.ok).toBe(true);
    const after = (
      await mailOn.gmail.listMessages({
        limit: 50,
        scope: "all",
      })
    ).messages;
    expect(after.length).toBe(before.length - 1);

    const undo = await actionsOn.undoLast();
    expect(undo.ok).toBe(true);
    const restored = (
      await mailOn.gmail.listMessages({
        limit: 50,
        scope: "all",
      })
    ).messages;
    expect(restored.length).toBe(before.length);

    const auditPath = join(enabled.stateDir, "audit.jsonl");
    expect(existsSync(auditPath)).toBe(true);
    const lines = readFileSync(auditPath, "utf8").trim().split("\n");
    expect(lines.length).toBeGreaterThanOrEqual(2);
  });
});
