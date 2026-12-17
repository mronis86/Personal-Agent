import { describe, expect, it } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../src/config.js";
import { createMailActions } from "../src/mail/actions.js";
import { createMailServices } from "../src/mail/index.js";
import {
  displayGmailLabels,
  extractListUnsubscribeUrl,
  gmailTabFromLabels,
  parseListUnsubscribeHeader,
} from "../src/mail/gmail-labels.js";
import { pickTrashPath } from "../src/mail/gmail-imap.js";
import { heuristicCleanup } from "../src/mail/fixtures.js";
import type { MessageSummary } from "../src/mail/types.js";

describe("gmail live classification signals", () => {
  it("maps X-GM-LABELS-style values to tabs", () => {
    expect(gmailTabFromLabels(["INBOX", "CATEGORY_PROMOTIONS"])).toBe(
      "Promotions",
    );
    expect(gmailTabFromLabels(["\\Inbox", "CATEGORY_SOCIAL"])).toBe("Social");
    expect(gmailTabFromLabels(["INBOX", "CATEGORY_UPDATES"])).toBe("Updates");
    expect(gmailTabFromLabels(["INBOX", "CATEGORY_PERSONAL"])).toBe("Primary");
    expect(gmailTabFromLabels(["INBOX"])).toBeNull();
  });

  it("detects List-Unsubscribe headers", () => {
    expect(parseListUnsubscribeHeader("<mailto:unsub@example.com>")).toBe(
      true,
    );
    expect(parseListUnsubscribeHeader("")).toBe(false);
    expect(parseListUnsubscribeHeader(undefined)).toBe(false);
    expect(
      extractListUnsubscribeUrl(
        "<mailto:unsub@example.com>, <https://example.com/unsub?u=1>",
      ),
    ).toBe("https://example.com/unsub?u=1");
  });

  it("leans delete on Promotions/Social with unsubscribe, protects Primary", () => {
    const messages: MessageSummary[] = [
      {
        id: "live_promo",
        mailbox: "gmail",
        from: "Deals <deals@shop.example.com>",
        subject: "This week only",
        receivedAt: "2026-03-01T00:00:00.000Z",
        snippet: "Store news",
        labels: ["INBOX", "CATEGORY_PROMOTIONS"],
        unread: true,
        gmailTab: "Promotions",
        hasListUnsubscribe: true,
      },
      {
        id: "live_social",
        mailbox: "gmail",
        from: "Social <notify@social.example.com>",
        subject: "You have 3 new notifications",
        receivedAt: "2026-03-01T00:00:00.000Z",
        snippet: "Open the app",
        labels: ["INBOX", "CATEGORY_SOCIAL"],
        unread: false,
        gmailTab: "Social",
        hasListUnsubscribe: true,
      },
      {
        id: "live_primary",
        mailbox: "gmail",
        from: "Alex <alex@example.com>",
        subject: "Lunch tomorrow?",
        receivedAt: "2026-03-01T00:00:00.000Z",
        snippet: "Are you free?",
        labels: ["INBOX", "CATEGORY_PERSONAL"],
        unread: true,
        gmailTab: "Primary",
        hasListUnsubscribe: false,
      },
    ];

    const suggestions = heuristicCleanup(messages);
    const byId = Object.fromEntries(suggestions.map((s) => [s.messageId, s]));
    expect(byId.live_promo?.action).toBe("delete");
    expect((byId.live_promo?.confidence ?? 0) >= 0.8).toBe(true);
    expect(byId.live_social?.action).toBe("delete");
    expect(byId.live_primary?.action).toBe("keep");
    expect(displayGmailLabels(["INBOX", "CATEGORY_PROMOTIONS"], "Promotions")).toContain(
      "Promotions",
    );
  });

  it("prefers Gmail Trash special-use / [Gmail]/Trash", () => {
    expect(
      pickTrashPath([
        { path: "INBOX" },
        { path: "[Gmail]/Trash", specialUse: "\\Trash" },
      ]),
    ).toBe("[Gmail]/Trash");
    expect(
      pickTrashPath([{ path: "INBOX" }, { path: "[Gmail]/Trash" }]),
    ).toBe("[Gmail]/Trash");
  });

  it("WRITE_DRY_RUN skips live IMAP mutation when writes are allowed", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "pa-dry-"));
    const config = loadConfig({
      AUTH_TOKEN: "test-token-1234",
      MAIL_MODE: "fixture",
      DATA_DIR: dataDir,
      ALLOW_WRITE_ACTIONS: "true",
      WRITE_DRY_RUN: "true",
    } as NodeJS.ProcessEnv);
    const mail = createMailServices(config);
    const before = (await mail.gmail.listMessages({ limit: 50 })).messages;
    const actions = createMailActions(config, mail);
    const del = await actions.deleteMessages([
      {
        messageId: before[0]!.id,
        sender: before[0]!.from,
        subject: before[0]!.subject,
      },
    ]);
    expect(del.ok).toBe(true);
    expect(del.dryRun).toBe(true);
    expect(del.results[0]?.dryRun).toBe(true);
    const after = (await mail.gmail.listMessages({ limit: 50 })).messages;
    // Dry-run must not remove messages even in fixture provider.
    expect(after.length).toBe(before.length);
  });

  it("fixture connection test reports inbox count", async () => {
    const config = loadConfig({
      AUTH_TOKEN: "test-token-1234",
      MAIL_MODE: "fixture",
      DATA_DIR: mkdtempSync(join(tmpdir(), "pa-conn-")),
    } as NodeJS.ProcessEnv);
    const mail = createMailServices(config);
    const result = await mail.gmail.testConnection!();
    expect(result.ok).toBe(true);
    expect((result.inboxCount ?? 0) >= 28).toBe(true);
    expect(result.trashPath).toBe("[Gmail]/Trash");
  });
});
