import { chromium, type BrowserContext } from "playwright";
import type { AppConfig } from "../config.js";
import { log } from "../logger.js";
import type {
  ListInboxInput,
  ListMessagesResult,
  MailboxProvider,
  MessageDetail,
  MessageSummary,
} from "./types.js";

/**
 * EXPERIMENTAL — Work Outlook via headless Chromium + persistent profile.
 * Browser starts only for a run and is closed afterward (low memory).
 * Employer policy may forbid this. See docs/outlook-policy.md.
 */
export function createOutlookWebProvider(config: AppConfig): MailboxProvider {
  async function withContext<T>(
    fn: (context: BrowserContext) => Promise<T>,
    headed = false,
  ): Promise<T> {
    log.info("outlook: launching browser on demand", { headed });
    const context = await chromium.launchPersistentContext(
      config.browserProfileDir,
      {
        headless: !headed,
        viewport: { width: 1280, height: 800 },
        args: ["--disable-dev-shm-usage", "--no-sandbox"],
      },
    );
    try {
      return await fn(context);
    } finally {
      await context.close();
      log.info("outlook: browser closed");
    }
  }

  return {
    id: "outlook-web",
    label: "Work Outlook Web (experimental, read-only scrape)",
    phase: "experimental",
    async listMessages(input: ListInboxInput): Promise<ListMessagesResult> {
      if (!config.OUTLOOK_ENABLED) {
        throw new Error(
          "Outlook is disabled. Set OUTLOOK_ENABLED=true after reading docs/outlook-policy.md.",
        );
      }
      const limit = Math.min(
        Math.max(input.limit ?? config.MAIL_FETCH_LIMIT, 1),
        100,
      );
      return withContext(async (context) => {
        const page = context.pages()[0] || (await context.newPage());
        await page.goto(config.OUTLOOK_START_URL, {
          waitUntil: "domcontentloaded",
          timeout: 120_000,
        });
        // Best-effort selectors — Outlook DOM changes often.
        await page.waitForTimeout(4000);
        const rows = page.locator('[role="option"], [data-convid], [aria-label*="Unread"], .jGG6V');
        const count = Math.min(await rows.count(), limit);
        const out: MessageSummary[] = [];
        for (let i = 0; i < count; i++) {
          const row = rows.nth(i);
          const label = ((await row.getAttribute("aria-label")) ||
            (await row.innerText().catch(() => "")) ||
            "").replace(/\s+/g, " ").trim();
          if (!label) continue;
          if (input.query && !label.toLowerCase().includes(input.query.toLowerCase())) {
            continue;
          }
          out.push({
            id: `outlook-row-${i}`,
            mailbox: "outlook-web",
            from: label.split(" ")[0] || "outlook",
            subject: label.slice(0, 160),
            receivedAt: new Date().toISOString(),
            snippet: label.slice(0, 160),
            labels: ["OUTLOOK", "EXPERIMENTAL"],
            unread: /unread/i.test(label),
          });
          if (config.MAIL_FETCH_DELAY_MS > 0) {
            await page.waitForTimeout(config.MAIL_FETCH_DELAY_MS);
          }
        }
        return {
          messages: out,
          pageFull: out.length >= limit,
          usedLookback: false,
        };
      });
    },
    async getMessage(messageId: string): Promise<MessageDetail | null> {
      if (!config.OUTLOOK_ENABLED) {
        throw new Error("Outlook is disabled.");
      }
      const m = /^outlook-row-(\d+)$/.exec(messageId);
      if (!m) return null;
      const index = Number(m[1]);
      return withContext(async (context) => {
        const page = context.pages()[0] || (await context.newPage());
        await page.goto(config.OUTLOOK_START_URL, {
          waitUntil: "domcontentloaded",
          timeout: 120_000,
        });
        await page.waitForTimeout(4000);
        const rows = page.locator('[role="option"], [data-convid], .jGG6V');
        if (index >= (await rows.count())) return null;
        await rows.nth(index).click();
        await page.waitForTimeout(2000);
        const bodyText = (
          (await page.locator('[role="document"], .Zz').first().innerText().catch(() => "")) ||
          (await page.innerText("body").catch(() => ""))
        )
          .replace(/\s+/g, " ")
          .trim()
          .slice(0, 8000);
        const subject = bodyText.slice(0, 120) || messageId;
        return {
          id: messageId,
          mailbox: "outlook-web",
          from: "outlook-web",
          to: [],
          subject,
          receivedAt: new Date().toISOString(),
          snippet: subject,
          labels: ["OUTLOOK", "EXPERIMENTAL"],
          unread: false,
          bodyText,
        };
      });
    },
  };
}

/** One-time interactive sign-in (headed). Use with noVNC when ENABLE_OUTLOOK_VNC=true. */
export async function runOutlookInteractiveLogin(
  config: AppConfig,
): Promise<{ ok: true; message: string }> {
  if (!config.OUTLOOK_ENABLED) {
    throw new Error("Set OUTLOOK_ENABLED=true first.");
  }
  log.info("outlook: starting interactive login browser");
  const context = await chromium.launchPersistentContext(
    config.browserProfileDir,
    {
      headless: false,
      viewport: { width: 1280, height: 800 },
      args: ["--disable-dev-shm-usage", "--no-sandbox"],
      env: {
        ...process.env,
        ...(process.env.DISPLAY ? {} : { DISPLAY: ":99" }),
      },
    },
  );
  try {
    const page = context.pages()[0] || (await context.newPage());
    await page.goto(config.OUTLOOK_START_URL, {
      waitUntil: "domcontentloaded",
      timeout: 180_000,
    });
    // Give the user time for MFA via noVNC / remote viewer
    await page.waitForTimeout(180_000);
    return {
      ok: true,
      message:
        "Login window ran for ~3 minutes. If sign-in finished, the profile is saved on the data volume.",
    };
  } finally {
    await context.close();
    log.info("outlook: interactive login browser closed");
  }
}
