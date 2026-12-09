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
    const primary = await gmail.listMessages({ scope: "primary" });
    expect(primary.length).toBeGreaterThan(5);
    expect(primary.every((m) => m.gmailTab === "Primary")).toBe(true);

    const promotions = await gmail.listMessages({ scope: "promotions" });
    expect(promotions.every((m) => m.gmailTab === "Promotions")).toBe(true);
    expect(promotions.length).toBeGreaterThan(3);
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
