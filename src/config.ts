import { z } from "zod";
import { mkdirSync } from "node:fs";
import { resolve } from "node:path";

const bool = (fallback: boolean) =>
  z
    .string()
    .optional()
    .transform((v) => {
      if (v === undefined || v === "") return fallback;
      return ["1", "true", "yes", "on"].includes(v.toLowerCase());
    });

const schema = z.object({
  PORT: z.coerce.number().default(8080),
  DATA_DIR: z.string().default("./data"),
  AUTH_TOKEN: z.string().min(8, "AUTH_TOKEN must be at least 8 characters"),
  MAIL_MODE: z.enum(["fixture", "live"]).default("fixture"),
  TZ: z.string().default("America/New_York"),
  DIGEST_CRON: z.string().default("0 8 * * *"),
  DIGEST_ENABLED: bool(true),

  // Default: local Ollama (OpenAI-compatible). Cloud API is optional.
  LLM_BASE_URL: z.string().default("http://ollama:11434/v1"),
  LLM_API_KEY: z.string().default("ollama"),
  LLM_MODEL: z.string().default("llama3.2:3b"),
  LLM_TIMEOUT_MS: z.coerce.number().int().min(5000).default(180_000),
  LLM_RETRIES: z.coerce.number().int().min(0).max(5).default(2),
  LLM_MAX_TOKENS: z.coerce.number().int().min(64).max(2048).default(400),
  LLM_MAX_INPUT_CHARS: z.coerce.number().int().min(500).max(20_000).default(3500),

  // Low-memory LLM chunk size (how many messages per model call). Does NOT cap fetch.
  MAIL_BATCH_SIZE: z.coerce.number().int().min(1).max(50).default(5),
  // How many messages to pull from a live mailbox for triage/digest / sender grouping.
  // Fixture mode ignores this and always loads the full sample set.
  // Default 200 so Sender Search clustering sees a useful slice; LLM still uses MAIL_BATCH_SIZE.
  MAIL_FETCH_LIMIT: z.coerce.number().int().min(1).max(500).default(200),
  // Only consider live mail newer than this many days (IMAP SINCE / Gmail newer_than).
  MAIL_LOOKBACK_DAYS: z.coerce.number().int().min(1).max(365).default(14),
  // Default Gmail tab to scan. Primary is the focus; other tabs are bonus.
  MAIL_SCOPE: z
    .enum(["primary", "promotions", "social", "updates", "forums", "all"])
    .default("primary"),
  // When MAIL_SCOPE=all (or Scan all tabs), cap per tab.
  MAIL_PER_TAB_LIMIT: z.coerce.number().int().min(1).max(100).default(25),
  MAIL_FETCH_DELAY_MS: z.coerce.number().int().min(0).default(250),

  GMAIL_USER: z.string().optional().default(""),
  GMAIL_APP_PASSWORD: z.string().optional().default(""),
  GMAIL_HOST: z.string().default("imap.gmail.com"),
  GMAIL_PORT: z.coerce.number().default(993),

  // Write actions (Trash moves) are off by default — explicit opt-in.
  ALLOW_WRITE_ACTIONS: bool(false),
  // When true with writes enabled: log + simulate only (no IMAP mutation).
  WRITE_DRY_RUN: bool(false),

  OUTLOOK_ENABLED: bool(false),
  OUTLOOK_EXPERIMENTAL: bool(true),
  OUTLOOK_START_URL: z
    .string()
    .default("https://outlook.office.com/mail/"),
  BROWSER_PROFILE_DIR: z.string().optional(),
  ENABLE_OUTLOOK_VNC: bool(false),
  VNC_PORT: z.coerce.number().default(5900),
  NOVNC_PORT: z.coerce.number().default(6080),
});

export type AppConfig = z.infer<typeof schema> & {
  browserProfileDir: string;
  stateDir: string;
};

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const parsed = schema.safeParse(env);
  if (!parsed.success) {
    const msg = parsed.error.issues
      .map((i) => `${i.path.join(".")}: ${i.message}`)
      .join("; ");
    throw new Error(`Invalid configuration: ${msg}`);
  }
  const c = parsed.data;
  const dataDir = resolve(c.DATA_DIR);
  const browserProfileDir = resolve(
    c.BROWSER_PROFILE_DIR || `${dataDir}/browser-profile`,
  );
  const stateDir = resolve(`${dataDir}/state`);
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(browserProfileDir, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  return { ...c, browserProfileDir, stateDir };
}

export function isLocalLlm(config: AppConfig): boolean {
  const url = config.LLM_BASE_URL.toLowerCase();
  return (
    url.includes("11434") ||
    url.includes("ollama") ||
    url.includes("127.0.0.1") ||
    url.includes("localhost")
  );
}

/** Redact secrets for any log/status payload. */
export function publicConfig(config: AppConfig) {
  return {
    port: config.PORT,
    mailMode: config.MAIL_MODE,
    timezone: config.TZ,
    digestCron: config.DIGEST_CRON,
    digestEnabled: config.DIGEST_ENABLED,
    llmBaseUrl: config.LLM_BASE_URL,
    llmModel: config.LLM_MODEL,
    llmLocal: isLocalLlm(config),
    llmTimeoutMs: config.LLM_TIMEOUT_MS,
    mailBatchSize: config.MAIL_BATCH_SIZE,
    mailFetchLimit: config.MAIL_FETCH_LIMIT,
    mailLookbackDays: config.MAIL_LOOKBACK_DAYS,
    mailScope: config.MAIL_SCOPE,
    mailPerTabLimit: config.MAIL_PER_TAB_LIMIT,
    gmailConfigured: Boolean(config.GMAIL_USER && config.GMAIL_APP_PASSWORD),
    gmailUserSet: Boolean(config.GMAIL_USER),
    allowWriteActions: config.ALLOW_WRITE_ACTIONS,
    writeDryRun: config.WRITE_DRY_RUN,
    outlookEnabled: config.OUTLOOK_ENABLED,
    outlookExperimental: config.OUTLOOK_EXPERIMENTAL,
    enableOutlookVnc: config.ENABLE_OUTLOOK_VNC,
    novncPort: config.NOVNC_PORT,
  };
}

/** Live mailbox fetch cap. Fixture mode callers should ignore this and load all samples. */
export function resolveMailFetchLimit(config: AppConfig): number {
  if (config.MAIL_MODE === "fixture") {
    return 1000;
  }
  return Math.min(500, Math.max(1, config.MAIL_FETCH_LIMIT));
}
