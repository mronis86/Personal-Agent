import { describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../src/config.js";
import { createMailServices } from "../src/mail/index.js";
import { createHeuristicLlm } from "../src/llm/client.js";
import { createTriageTools } from "../src/agent/triage.js";

describe("board is source of truth", () => {
  it("chat summarize fills cards and persists latest board", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "pa-board-"));
    const config = loadConfig({
      AUTH_TOKEN: "test-token-1234",
      MAIL_MODE: "fixture",
      LLM_API_KEY: "ollama",
      LLM_BASE_URL: "http://127.0.0.1:9/v1",
      DATA_DIR: dataDir,
      DIGEST_ENABLED: "false",
      MAIL_BATCH_SIZE: "5",
      MAIL_SCOPE: "all",
    } as NodeJS.ProcessEnv);

    const mail = createMailServices(config);
    const triage = createTriageTools(mail, config, createHeuristicLlm());

    const stages: string[] = [];
    const chat = await triage.chat("summarize my inbox", (u) => {
      stages.push(typeof u === "string" ? u : u.label);
    });

    expect(chat.boardUpdated).toBe(true);
    expect(chat.cards?.length).toBeGreaterThan(0);
    expect(chat.reply.toLowerCase()).toMatch(/board updated|kanban|columns/);

    const cats = new Set(chat.cards!.map((c) => c.category));
    expect(cats.size).toBeGreaterThan(1);

    const boardFile = join(config.stateDir, "latest-board.json");
    expect(existsSync(boardFile)).toBe(true);
    const saved = JSON.parse(readFileSync(boardFile, "utf8"));
    expect(saved.cards.length).toBe(chat.cards!.length);

    const reloaded = triage.getLatestBoard();
    expect(reloaded?.cards.length).toBe(chat.cards!.length);

    expect(stages.some((s) => /Fetched \d+ email/.test(s))).toBe(true);
    expect(stages.some((s) => /Classifying \d+\/\d+/.test(s))).toBe(true);
  });
});
