import { describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:http";
import { loadConfig } from "../src/config.js";
import { createMailServices } from "../src/mail/index.js";
import { createHeuristicLlm } from "../src/llm/client.js";
import { createTriageTools } from "../src/agent/triage.js";
import { startDigestScheduler } from "../src/digest/scheduler.js";
import { createMailActions } from "../src/mail/actions.js";
import { createAppServer } from "../src/server/app.js";
import {
  buildTabSearchGmraw,
  normalizeLookbackDays,
} from "../src/mail/gmail-imap.js";
import {
  aggregateTabStats,
  searchCountIsApproximate,
} from "../src/mail/mailbox-stats.js";

async function listen(server: ReturnType<typeof createServer>) {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("no port");
  return addr.port;
}

describe("normalizeLookbackDays", () => {
  it("treats null / 0 / empty as all-time; omitted uses fallback", () => {
    expect(normalizeLookbackDays(null)).toBeNull();
    expect(normalizeLookbackDays(0)).toBeNull();
    expect(normalizeLookbackDays(-3)).toBeNull();
    expect(normalizeLookbackDays(undefined)).toBeNull();
    expect(normalizeLookbackDays(undefined, 14)).toBe(14);
    expect(normalizeLookbackDays(30, 14)).toBe(30);
    expect(normalizeLookbackDays(400)).toBe(365);
  });
});

describe("buildTabSearchGmraw unread + all-time", () => {
  it("omits newer_than when lookback is null/0 and can add is:unread", () => {
    expect(
      buildTabSearchGmraw({ tab: "Primary", lookbackDays: null }),
    ).toBe("in:inbox category:primary");
    expect(
      buildTabSearchGmraw({ tab: "Social", lookbackDays: 0, unreadOnly: true }),
    ).toBe("in:inbox category:social is:unread");
    expect(
      buildTabSearchGmraw({
        tab: "Promotions",
        lookbackDays: 14,
        unreadOnly: true,
      }),
    ).toBe("newer_than:14d in:inbox category:promotions is:unread");
  });
});

describe("aggregateTabStats + approximate heuristic", () => {
  it("sums selected tabs and flags approximate", () => {
    const agg = aggregateTabStats([
      { tab: "Primary", total: 100, unread: 40, approximate: false },
      { tab: "Promotions", total: 250, unread: 200, approximate: true },
    ]);
    expect(agg.selectedTotal).toBe(350);
    expect(agg.selectedUnread).toBe(240);
    expect(agg.approximate).toBe(true);
    expect(searchCountIsApproximate(249)).toBe(false);
    expect(searchCountIsApproximate(250)).toBe(true);
  });
});

describe("GET /api/mail/stats (fixture)", () => {
  it("returns selected tab total/unread for Primary", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "pa-stats-"));
    const config = loadConfig({
      AUTH_TOKEN: "test-token-1234",
      MAIL_MODE: "fixture",
      DATA_DIR: dataDir,
      DIGEST_ENABLED: "false",
    } as NodeJS.ProcessEnv);
    const mail = createMailServices(config);
    const triage = createTriageTools(mail, config, createHeuristicLlm());
    const digest = startDigestScheduler(config, triage);
    const actions = createMailActions(config, mail);
    const server = createAppServer({ config, mail, triage, digest, actions });
    const port = await listen(server);
    try {
      const res = await fetch(
        `http://127.0.0.1:${port}/api/mail/stats?tabs=Primary`,
        { headers: { Authorization: "Bearer test-token-1234" } },
      );
      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        ok: boolean;
        selectedTotal: number;
        selectedUnread: number;
        inboxTotal?: number;
        inboxUnread?: number;
        tabs: { tab: string; total: number; unread: number }[];
        approximate: boolean;
        source?: string;
      };
      expect(body.ok).toBe(true);
      expect(body.source).toBe("fixture");
      expect(body.tabs).toHaveLength(1);
      expect(body.tabs[0]!.tab).toBe("Primary");
      expect(body.selectedTotal).toBe(body.tabs[0]!.total);
      expect(body.selectedUnread).toBe(body.tabs[0]!.unread);
      expect(body.selectedTotal).toBeGreaterThan(0);
      expect(body.inboxTotal).toBeGreaterThanOrEqual(body.selectedTotal);
      expect(typeof body.inboxUnread).toBe("number");
    } finally {
      server.close();
    }
  });
});

describe("cleanup assistant UI copy", () => {
  it("exposes mailbox stats, Emails label, all-time Days, and Load next of ~unread", () => {
    const html = readFileSync(join(process.cwd(), "public/index.html"), "utf8");
    const js = readFileSync(join(process.cwd(), "public/app.js"), "utf8");
    expect(html).toMatch(/id="mailbox-stats"/);
    expect(html).toMatch(/id="inbox-batch-bar"/);
    expect(html).toMatch(/>\s*Emails\s*</);
    expect(html).toMatch(/min="0"/);
    expect(html).toMatch(/placeholder="all"/);
    expect(js).toMatch(/Loaded \$\{loadedN\}\$\{ofUnread\} · Load next/);
    expect(js).toMatch(/of ~\$\{unreadEst\} unread/);
    expect(js).toMatch(/Load next · \$\{lim\}/);
    expect(js).toMatch(/readLookbackDays/);
    expect(js).toMatch(/refreshMailboxStats/);
    expect(js).toMatch(/applyLookbackForBoardView/);
    // Shared Load next is visible outside Sender Search only.
    expect(js).toMatch(/btn\.hidden = isFoot \? !inSender : false/);
  });
});
