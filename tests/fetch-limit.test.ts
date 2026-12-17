import { describe, expect, it } from "vitest";
import { mkdtempSync, writeFileSync, mkdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../src/config.js";
import { createMailServices } from "../src/mail/index.js";
import { createHeuristicLlm } from "../src/llm/client.js";
import { createTriageTools } from "../src/agent/triage.js";
import { resolveLivePerTabFetchLimit } from "../src/mail/gmail-imap.js";
import {
  FIXTURES,
  FIXTURE_SET_VERSION,
  createFixtureProvider,
  heuristicCleanup,
} from "../src/mail/fixtures.js";

describe("live IMAP per-tab fetch limit (no leftover 50 cap)", () => {
  it("honors MAIL_FETCH_LIMIT=200 for single-tab Sender Search", () => {
    expect(
      resolveLivePerTabFetchLimit({
        scope: "primary",
        limit: 200,
        mailFetchLimit: 200,
        mailPerTabLimit: 25,
      }),
    ).toBe(200);
    expect(
      resolveLivePerTabFetchLimit({
        scope: "promotions",
        limit: 200,
        mailFetchLimit: 50,
        mailPerTabLimit: 25,
      }),
    ).toBe(200);
  });

  it("does not clamp single-tab fetches to the old hard-cap of 50", () => {
    expect(
      resolveLivePerTabFetchLimit({
        scope: "primary",
        limit: 200,
        mailFetchLimit: 200,
        mailPerTabLimit: 25,
      }),
    ).toBeGreaterThan(50);
    expect(
      resolveLivePerTabFetchLimit({
        scope: "primary",
        mailFetchLimit: 200,
        mailPerTabLimit: 25,
      }),
    ).toBe(200);
  });

  it("keeps all-tabs mode on MAIL_PER_TAB_LIMIT (≤100)", () => {
    expect(
      resolveLivePerTabFetchLimit({
        scope: "all",
        limit: 200,
        mailFetchLimit: 200,
        mailPerTabLimit: 25,
      }),
    ).toBe(25);
    expect(
      resolveLivePerTabFetchLimit({
        scope: "all",
        perTabLimit: 80,
        mailFetchLimit: 200,
        mailPerTabLimit: 25,
      }),
    ).toBe(80);
    expect(
      resolveLivePerTabFetchLimit({
        scope: "all",
        perTabLimit: 999,
        mailFetchLimit: 200,
        mailPerTabLimit: 25,
      }),
    ).toBe(100);
  });

  it("explicit multi-select tabs use fetch limit per tab (not classic all cap)", () => {
    expect(
      resolveLivePerTabFetchLimit({
        scope: "all",
        tabs: ["Primary", "Promotions", "Social"],
        limit: 200,
        mailFetchLimit: 200,
        mailPerTabLimit: 25,
      }),
    ).toBe(200);
  });

  it("source no longer contains Math.min(50, …) IMAP clamp", () => {
    const src = readFileSync(
      join(process.cwd(), "src/mail/gmail-imap.ts"),
      "utf8",
    );
    expect(src).toMatch(/resolveLivePerTabFetchLimit/);
    expect(src).not.toMatch(/Math\.min\(\s*50\s*,/);
  });
});

describe("fetch limit vs LLM batch size", () => {
  it("fixture provider always returns the full sample set for scope=all", async () => {
    const gmail = createFixtureProvider("gmail");
    const tiny = (await gmail.listMessages({ limit: 1, scope: "all" })).messages;
    const huge = (await gmail.listMessages({ limit: 999, scope: "all" })).messages;
    expect(tiny.length).toBe(FIXTURES.length);
    expect(huge.length).toBe(FIXTURES.length);
  });

  it("fixture triage ignores MAIL_BATCH_SIZE=5 and still boards all samples", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "pa-fetch-"));
    const config = loadConfig({
      AUTH_TOKEN: "test-token-1234",
      MAIL_MODE: "fixture",
      LLM_API_KEY: "ollama",
      LLM_BASE_URL: "http://127.0.0.1:9/v1",
      DATA_DIR: dataDir,
      DIGEST_ENABLED: "false",
      // Old .env value that previously capped the board at 5.
      MAIL_BATCH_SIZE: "5",
      MAIL_FETCH_LIMIT: "5",
    } as NodeJS.ProcessEnv);

    expect(config.MAIL_BATCH_SIZE).toBe(5);
    expect(config.MAIL_FETCH_LIMIT).toBe(5);

    const triage = createTriageTools(
      createMailServices(config),
      config,
      createHeuristicLlm(),
    );
    const result = await triage.triageMailbox("gmail", undefined, {
      scope: "all",
    });
    expect(result.cards.length).toBe(FIXTURES.length);
    expect(result.messages.length).toBe(FIXTURES.length);
    expect(result.scope).toBe("all");

    const board = triage.getLatestBoard();
    expect(board?.fetchedCount).toBe(FIXTURES.length);
    expect(board?.fixtureSetVersion).toBe(FIXTURE_SET_VERSION);
    expect(board?.mailMode).toBe("fixture");
  });

  it("heuristics alone mark ≥8 clear junk fixtures for Suggested delete", () => {
    const suggestions = heuristicCleanup(
      FIXTURES.map(({ bodyText: _b, to: _t, ...summary }) => summary),
    );
    const deletes = suggestions.filter(
      (s) => s.action === "delete" && (s.confidence ?? 0) >= 0.8,
    );
    expect(deletes.length).toBeGreaterThanOrEqual(8);
    const protectedIds = new Set([
      "msg_fixture_001",
      "msg_fixture_005",
      "msg_fixture_008",
      "msg_fixture_009",
      "msg_fixture_010",
      "msg_fixture_011",
    ]);
    for (const d of deletes) {
      expect(protectedIds.has(d.messageId)).toBe(false);
    }
  });

  it("ignores a persisted board from an older fixture set", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "pa-stale-"));
    const stateDir = join(dataDir, "state");
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(
      join(stateDir, "latest-board.json"),
      JSON.stringify({
        savedAt: "2026-01-01T00:00:00.000Z",
        mailbox: "gmail",
        headline: "5 msgs",
        narrative: "stale",
        source: "old",
        mailMode: "fixture",
        fixtureSetVersion: "fixtures-v1-5",
        fetchedCount: 5,
        cards: [
          {
            messageId: "old",
            from: "a@example.com",
            subject: "old",
            summary: "old",
            category: "Other",
            action: "keep",
            important: false,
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
      MAIL_BATCH_SIZE: "5",
    } as NodeJS.ProcessEnv);

    const triage = createTriageTools(
      createMailServices(config),
      config,
      createHeuristicLlm(),
    );
    expect(triage.getLatestBoard()).toBeNull();
  });
});
