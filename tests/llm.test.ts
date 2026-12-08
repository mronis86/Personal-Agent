import { describe, expect, it } from "vitest";
import { loadConfig, isLocalLlm } from "../src/config.js";

describe("llm defaults", () => {
  it("defaults to local ollama endpoint", () => {
    const config = loadConfig({
      AUTH_TOKEN: "test-token-1234",
      DATA_DIR: "./data-test-llm",
    } as NodeJS.ProcessEnv);
    expect(config.LLM_BASE_URL).toContain("11434");
    expect(config.LLM_MODEL).toContain("llama3.2");
    expect(isLocalLlm(config)).toBe(true);
    expect(config.LLM_TIMEOUT_MS).toBeGreaterThanOrEqual(60_000);
  });
});
