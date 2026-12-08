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
      MAIL_BATCH_SIZE: "30",
      ALLOW_WRITE_ACTIONS: "false",
    } as NodeJS.ProcessEnv);

    const mail = createMailServices(config);
    const triage = createTriageTools(mail, config, createHeuristicLlm());
    const result = await triage.triageMailbox("gmail");

    const cats = new Set(result.cards.map((c) => c.category));
    for (const need of [
      "Personal",
      "Receipts",
      "Promotions",
      "Updates",
      "Other",
      "Delete",
    ]) {
      expect(cats.has(need as any)).toBe(true);
    }

    const deletes = result.cards.filter((c) => c.category === "Delete");
    expect(deletes.length).toBeGreaterThanOrEqual(4);
    for (const d of deletes) {
      expect(d.action).toBe("delete");
      expect(d.deleteReason).toBeTruthy();
      expect((d.deleteConfidence ?? 0) >= 0.8).toBe(true);
    }

    // Borderline / protected should never land in Delete.
    const protectedIds = new Set([
      "msg_fixture_005",
      "msg_fixture_008",
      "msg_fixture_009",
      "msg_fixture_010",
      "msg_fixture_001",
    ]);
    for (const c of deletes) {
      expect(protectedIds.has(c.messageId)).toBe(false);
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
    const before = await mailOn.gmail.listMessages({ limit: 50 });
    const del = await actionsOn.deleteMessages([
      {
        messageId: "msg_fixture_017",
        sender: "MegaMart Deals <noreply@megamart-promo.example>",
        subject: "EXPIRED",
      },
    ]);
    expect(del.ok).toBe(true);
    expect(del.results[0]?.ok).toBe(true);
    const after = await mailOn.gmail.listMessages({ limit: 50 });
    expect(after.length).toBe(before.length - 1);

    const undo = await actionsOn.undoLast();
    expect(undo.ok).toBe(true);
    const restored = await mailOn.gmail.listMessages({ limit: 50 });
    expect(restored.length).toBe(before.length);

    const auditPath = join(enabled.stateDir, "audit.jsonl");
    expect(existsSync(auditPath)).toBe(true);
    const lines = readFileSync(auditPath, "utf8").trim().split("\n");
    expect(lines.length).toBeGreaterThanOrEqual(2);
  });
});
