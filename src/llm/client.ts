import OpenAI from "openai";
import type { AppConfig } from "../config.js";
import { isLocalLlm } from "../config.js";
import { log } from "../logger.js";

export type LlmClient = {
  complete: (system: string, user: string) => Promise<string>;
};

function sleep(ms: number) {
  return new Promise((r) => setTimeout(r, ms));
}

function truncate(text: string, max: number): string {
  if (text.length <= max) return text;
  return `${text.slice(0, max)}\n…[truncated for small local model]`;
}

export function createLlmClient(config: AppConfig): LlmClient {
  const apiKey = config.LLM_API_KEY || "ollama";
  const client = new OpenAI({
    apiKey,
    baseURL: config.LLM_BASE_URL,
    timeout: config.LLM_TIMEOUT_MS,
    maxRetries: 0, // we retry ourselves with backoff for slow CPU models
  });

  return {
    async complete(system, user) {
      const systemPrompt = truncate(system, 800);
      const userPrompt = truncate(user, config.LLM_MAX_INPUT_CHARS);
      log.info("llm request", {
        model: config.LLM_MODEL,
        baseUrl: config.LLM_BASE_URL,
        local: isLocalLlm(config),
        inputChars: userPrompt.length,
        timeoutMs: config.LLM_TIMEOUT_MS,
      });

      let lastError: unknown;
      const attempts = config.LLM_RETRIES + 1;
      for (let i = 0; i < attempts; i++) {
        try {
          const res = await client.chat.completions.create({
            model: config.LLM_MODEL,
            temperature: 0.1,
            max_tokens: config.LLM_MAX_TOKENS,
            messages: [
              { role: "system", content: systemPrompt },
              { role: "user", content: userPrompt },
            ],
          });
          return res.choices[0]?.message?.content?.trim() || "";
        } catch (err) {
          lastError = err;
          log.warn("llm attempt failed", {
            attempt: i + 1,
            attempts,
            error: String(err),
          });
          if (i < attempts - 1) {
            await sleep(1500 * (i + 1));
          }
        }
      }
      throw new Error(`LLM failed after ${attempts} attempts: ${String(lastError)}`);
    },
  };
}

/** Offline fallback for tests / when Ollama is not up yet. */
export function createHeuristicLlm(): LlmClient {
  return {
    async complete(_system, user) {
      return [
        "## Summary (heuristic fallback)",
        "",
        "Local model unavailable; used a rules-based summary.",
        "",
        "### Categories",
        "- Personal / actionable",
        "- Receipts / purchases",
        "- Promotions / updates",
        "",
        "### Cleanup suggestions only",
        "- Keep personal threads",
        "- Label receipts later",
        "- Unsubscribe from promos later (v1 cannot apply changes)",
        "",
        "Input excerpt:",
        user.slice(0, 500),
      ].join("\n");
    },
  };
}
