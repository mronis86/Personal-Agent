import { describe, expect, it } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../src/config.js";
import { createMailServices } from "../src/mail/index.js";
import { createHeuristicLlm } from "../src/llm/client.js";
import { createTriageTools } from "../src/agent/triage.js";
import { FIXTURE_SET_VERSION } from "../src/mail/fixtures.js";

describe("cumulative Loaded count across Load more", () => {
  it("nextOffset accumulates from prior board when request offset is 0 (exclude/UID path)", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "pa-cum-"));
    const stateDir = join(dataDir, "state");
    mkdirSync(stateDir, { recursive: true });

    // Simulate a completed first Triage batch of 200 still on disk.
    // Live Load more sends offset=0 + excludeMessageIds; request offset must not
    // reset Loaded back to the batch size.
    writeFileSync(
      join(stateDir, "latest-board.json"),
      JSON.stringify({
        savedAt: "2026-12-17T00:00:00.000Z",
        mailbox: "gmail",
        headline: "200 msgs",
        narrative: "prior",
        source: "test",
        mailMode: "fixture",
        fixtureSetVersion: FIXTURE_SET_VERSION,
        fetchedCount: 200,
        nextOffset: 200,
        hasMore: true,
        cards: [
          {
            messageId: "msg_fixture_001",
            from: "a@example.com",
            subject: "prior-1",
            summary: "prior",
            category: "Other",
            action: "keep",
            important: false,
            gmailTab: "Primary",
          },
          {
            messageId: "seed-only-keep",
            from: "seed@example.com",
            subject: "seed",
            summary: "seed",
            category: "Other",
            action: "keep",
            important: false,
            gmailTab: "Primary",
          },
        ],
      }),
      "utf8",
    );

    const config = loadConfig({
      AUTH_TOKEN: "test-token-1234",
      MAIL_MODE: "fixture",
      DATA_DIR: dataDir,
      DIGEST_ENABLED: "false",
      LLM_API_KEY: "ollama",
      LLM_BASE_URL: "http://127.0.0.1:9/v1",
    } as NodeJS.ProcessEnv);

    const triage = createTriageTools(
      createMailServices(config),
      config,
      createHeuristicLlm(),
    );

    const prior = triage.getLatestBoard();
    expect(prior?.nextOffset).toBe(200);
    expect(prior?.cards.length).toBe(2);

    // Mimic client Load more: accumulate + offset 0 (exclude/UID cursor path).
    const result = await triage.triageMailbox("gmail", undefined, {
      scope: "primary",
      accumulate: true,
      offset: 0,
      excludeMessageIds: prior!.cards.map((c) => c.messageId),
    });

    const batch = result.batchFetched ?? 0;
    expect(batch).toBeGreaterThan(0);
    // Loaded must grow from the prior 200, not reset to this request's offset (0)+batch.
    expect(result.nextOffset).toBeGreaterThanOrEqual(200 + batch);
    expect(result.fetchedCount).toBe(result.cards.length);
    // Prior seed card survives merge even if fixtures re-list overlapping ids.
    expect(result.cards.some((c) => c.messageId === "seed-only-keep")).toBe(
      true,
    );
    expect(result.cards.length).toBeGreaterThanOrEqual(2);

    const saved = triage.getLatestBoard();
    expect(saved?.nextOffset).toBe(result.nextOffset);
    expect(saved?.fetchedCount).toBe(result.cards.length);
  });

  it("UI merges mid-Load-more progress cards and uses cumulative Loaded", () => {
    const js = readFileSync(join(process.cwd(), "public/app.js"), "utf8");
    expect(js).toMatch(/empty progress payload/);
    expect(js).toMatch(/byId\.set\(c\.messageId, c\)/);
    expect(js).toMatch(
      /fetchOffset = Math\.max\(result\.nextOffset, Number\(fetchedHint\)/,
    );
    expect(js).toMatch(
      /Number\(result\.nextOffset\) \|\| 0[\s\S]*Number\(result\.fetchedCount\)/,
    );
  });
});
