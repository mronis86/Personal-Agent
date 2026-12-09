import { describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.js";
import { createMailServices } from "../src/mail/index.js";
import { createHeuristicLlm } from "../src/llm/client.js";
import { createTriageTools } from "../src/agent/triage.js";

describe("triage fixture mode", () => {
  it("returns a narrative with heuristic LLM", async () => {
    const config = loadConfig({
      AUTH_TOKEN: "test-token-1234",
      MAIL_MODE: "fixture",
      LLM_API_KEY: "ollama",
      LLM_BASE_URL: "http://127.0.0.1:9/v1",
      DATA_DIR: "./data-test",
      MAIL_BATCH_SIZE: "5",
      MAIL_SCOPE: "primary",
      DIGEST_ENABLED: "false",
    } as NodeJS.ProcessEnv);
    const mail = createMailServices(config);
    const triage = createTriageTools(mail, config, createHeuristicLlm());
    const result = await triage.triageMailbox("gmail");
    expect(result.messages.length).toBeGreaterThan(0);
    expect(result.narrative.toLowerCase()).toMatch(/summary|headline|categor/);
    expect(result.suggestions.length).toBeGreaterThan(0);
  });
});
