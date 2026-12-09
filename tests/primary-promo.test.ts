import { describe, expect, it } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../src/config.js";
import { createMailServices } from "../src/mail/index.js";
import { createHeuristicLlm } from "../src/llm/client.js";
import { createTriageTools } from "../src/agent/triage.js";
import { heuristicCleanup } from "../src/mail/fixtures.js";
import type { MessageSummary } from "../src/mail/types.js";

describe("Primary-tab marketing with List-Unsubscribe", () => {
  it("heuristic: Vessi-like Primary + Unsub + sale language → delete", () => {
    const msg: MessageSummary = {
      id: "live_vessi",
      mailbox: "gmail",
      from: "Vessi <information@vessi.com>",
      subject: "Last hours: Stormburst from $109",
      receivedAt: "2026-03-08T00:00:00.000Z",
      snippet: "Last hours to shop Stormburst from $109",
      labels: ["INBOX", "CATEGORY_PERSONAL", "UNREAD"],
      unread: true,
      gmailTab: "Primary",
      hasListUnsubscribe: true,
    };
    const [suggestion] = heuristicCleanup([msg]);
    expect(suggestion?.action).toBe("delete");
    expect((suggestion?.confidence ?? 0) >= 0.8).toBe(true);
    expect(suggestion?.whySignals?.join(" ")).toMatch(/unsubscribe/i);
    expect(suggestion?.whySignals?.join(" ") + suggestion?.reason).toMatch(
      /sale|promo|bulk|unsubscribe/i,
    );
    // Must NOT claim personal/protected keep.
    expect(suggestion?.reason).not.toMatch(/protected/i);
  });

  it("fixture 031 (Primary marketing) lands in Suggested delete with Why", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "pa-vessi-"));
    const config = loadConfig({
      AUTH_TOKEN: "test-token-1234",
      MAIL_MODE: "fixture",
      DATA_DIR: dataDir,
      DIGEST_ENABLED: "false",
      MAIL_SCOPE: "primary",
    } as NodeJS.ProcessEnv);
    const triage = createTriageTools(
      createMailServices(config),
      config,
      createHeuristicLlm(),
    );
    const result = await triage.triageMailbox("gmail", undefined, {
      scope: "primary",
    });
    const card = result.cards.find((c) => c.messageId === "msg_fixture_031");
    expect(card).toBeTruthy();
    expect(card!.gmailTab).toBe("Primary");
    expect(card!.category).toBe("Delete");
    expect(card!.action).toBe("delete");
    expect((card!.whySignals || []).length).toBeGreaterThan(0);
    expect(card!.category).not.toBe("Personal");
  });

  it("still protects receipts/bank/personal people in Primary", () => {
    const messages: MessageSummary[] = [
      {
        id: "receipt",
        mailbox: "gmail",
        from: "Shop <noreply@shop.example.com>",
        subject: "Your receipt for order #1",
        receivedAt: "2026-03-08T00:00:00.000Z",
        snippet: "Thanks for your purchase",
        labels: ["INBOX", "CATEGORY_PURCHASES"],
        unread: true,
        gmailTab: "Primary",
        hasListUnsubscribe: false,
      },
      {
        id: "person",
        mailbox: "gmail",
        from: "Alice <alice@example.com>",
        subject: "Weekend hike",
        receivedAt: "2026-03-08T00:00:00.000Z",
        snippet: "Want to leave Saturday?",
        labels: ["INBOX", "CATEGORY_PERSONAL"],
        unread: true,
        gmailTab: "Primary",
        hasListUnsubscribe: false,
      },
    ];
    const byId = Object.fromEntries(
      heuristicCleanup(messages).map((s) => [s.messageId, s]),
    );
    expect(byId.receipt?.action).toBe("label");
    expect(byId.person?.action).toBe("keep");
  });
});
