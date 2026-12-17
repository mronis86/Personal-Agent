import { describe, expect, it } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../src/config.js";
import { createMailServices } from "../src/mail/index.js";
import { createHeuristicLlm } from "../src/llm/client.js";
import { createTriageTools } from "../src/agent/triage.js";
import { createCategoryStore } from "../src/mail/categories.js";
import { createFixtureProvider } from "../src/mail/fixtures.js";

describe("gmail tab-first triage", () => {
  it("defaults fixture primary scope to Primary-tab mail only", async () => {
    const gmail = createFixtureProvider("gmail");
    const primary = (await gmail.listMessages({ scope: "primary" })).messages;
    expect(primary.length).toBeGreaterThan(5);
    expect(primary.every((m) => m.gmailTab === "Primary")).toBe(true);

    const promotions = (await gmail.listMessages({ scope: "promotions" }))
      .messages;
    expect(promotions.every((m) => m.gmailTab === "Promotions")).toBe(true);
    expect(promotions.length).toBeGreaterThan(3);
  });

  it("explicit tabs multi-select returns only those tabs", async () => {
    const gmail = createFixtureProvider("gmail");
    const mixed = (
      await gmail.listMessages({
        tabs: ["Primary", "Promotions", "Social"],
        limit: 200,
      })
    ).messages;
    expect(mixed.length).toBeGreaterThan(5);
    expect(
      mixed.every((m) =>
        ["Primary", "Promotions", "Social"].includes(m.gmailTab || ""),
      ),
    ).toBe(true);
    expect(mixed.some((m) => m.gmailTab === "Primary")).toBe(true);
    expect(mixed.some((m) => m.gmailTab === "Promotions")).toBe(true);
    expect(mixed.every((m) => m.gmailTab !== "Updates")).toBe(true);

    const marketingAlias = (
      await gmail.listMessages({
        // normalizeRequestedGmailTabs maps Marketing → Promotions
        tabs: ["Marketing"] as unknown as ["Promotions"],
      })
    ).messages;
    expect(
      marketingAlias.every((m) => m.gmailTab === "Promotions"),
    ).toBe(true);
    expect(marketingAlias.length).toBeGreaterThan(0);
  });

  it("triage with tabs accumulates Primary + Promotions only", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "pa-tabs-multi-"));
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
      tabs: ["Primary", "Promotions"],
    });
    expect(result.tabs).toEqual(["Primary", "Promotions"]);
    expect(result.tabCounts?.Primary).toBeGreaterThan(0);
    expect(result.tabCounts?.Promotions).toBeGreaterThan(0);
    expect(result.tabCounts?.Updates ?? 0).toBe(0);
    expect(
      result.cards.every((c) =>
        ["Primary", "Promotions"].includes(String(c.gmailTab || "")),
      ),
    ).toBe(true);
  });

  it("scan-all returns every tab with cards", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "pa-tabs-"));
    const config = loadConfig({
      AUTH_TOKEN: "test-token-1234",
      MAIL_MODE: "fixture",
      DATA_DIR: dataDir,
      DIGEST_ENABLED: "false",
      MAIL_SCOPE: "primary",
      MAIL_PER_TAB_LIMIT: "20",
    } as NodeJS.ProcessEnv);
    const triage = createTriageTools(
      createMailServices(config),
      config,
      createHeuristicLlm(),
    );
    const result = await triage.triageMailbox("gmail", undefined, {
      scope: "all",
    });
    expect(result.tabCounts?.Primary).toBeGreaterThan(0);
    expect(result.tabCounts?.Promotions).toBeGreaterThan(0);
    expect(result.tabCounts?.Social).toBeGreaterThan(0);
    expect(result.tabCounts?.Updates).toBeGreaterThan(0);
    expect(
      result.cards.filter((c) => c.category === "Delete").length,
    ).toBeGreaterThanOrEqual(8);
  });

  it("persists custom categories for later UI / prompts", () => {
    const dataDir = mkdtempSync(join(tmpdir(), "pa-cats-"));
    const config = loadConfig({
      AUTH_TOKEN: "test-token-1234",
      MAIL_MODE: "fixture",
      DATA_DIR: dataDir,
    } as NodeJS.ProcessEnv);
    const store = createCategoryStore(config);
    store.upsertCustom({
      id: "Travel",
      name: "Travel",
      description: "Flights and hotels",
      keywords: ["boarding pass", "itinerary"],
    });
    const model = store.getModel();
    expect(model.builtinIds).toContain("Personal");
    expect(model.columns.some((c) => c.id === "travel")).toBe(true);
    expect(store.promptBlock()).toContain("Travel");
  });
});
