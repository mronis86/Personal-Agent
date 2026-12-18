import { describe, expect, it } from "vitest";
import {
  mkdtempSync,
  readFileSync,
  existsSync,
  appendFileSync,
} from "node:fs";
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
import { FIXTURES, createFixtureProvider } from "../src/mail/fixtures.js";
import {
  classifySubtype,
  clusterBySender,
  compareByCountDescThenName,
  extractListUnsubscribeUrl,
  parseSender,
  preferBrandDisplayName,
  registrableDomain,
  rollupBySender,
  scoreCleanupCandidate,
  LOW_VOLUME_BUCKET_KEY,
} from "../src/mail/sender-groups.js";
import type { MessageSummary } from "../src/mail/types.js";

async function listen(server: ReturnType<typeof createServer>) {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("no port");
  return addr.port;
}

function cookieHeader(token: string) {
  return `pa_token=${encodeURIComponent(token)}`;
}

describe("sender clustering + subtype heuristics", () => {
  it("parses display name + domain into a stable key", () => {
    const a = parseSender("Amazon.com <auto-confirm@amazon.example.com>");
    const b = parseSender("Amazon.com <shipment-tracking@amazon.example.com>");
    expect(a.displayName).toBe("Amazon");
    expect(a.domain).toBe("amazon.example.com");
    expect(a.key).toBe(b.key);
  });

  it("classifies Amazon-like orders vs shipping vs promo vs other", () => {
    expect(
      classifySubtype({
        id: "1",
        from: "Amazon.com <auto-confirm@amazon.example.com>",
        subject: "Your order #112-4455667-8899001",
        snippet: "Thanks for your order",
        labels: ["INBOX"],
      }),
    ).toBe("Orders");

    expect(
      classifySubtype({
        id: "2",
        from: "Amazon.com <shipment-tracking@amazon.example.com>",
        subject: "Your package was delivered",
        snippet: "Delivered today",
        labels: ["INBOX"],
      }),
    ).toBe("Shipping");

    expect(
      classifySubtype({
        id: "3",
        from: "Amazon.com <store-news@amazon.example.com>",
        subject: "Deals for you — flash sale ends tonight",
        snippet: "Shop now",
        labels: ["INBOX", "CATEGORY_PROMOTIONS"],
        hasListUnsubscribe: true,
        gmailTab: "Promotions",
      }),
    ).toBe("Promo/Marketing");

    expect(
      classifySubtype({
        id: "4",
        from: "Amazon.com <account-update@amazon.example.com>",
        subject: "New sign-in to your Amazon account",
        snippet: "If this was you, no action needed",
        labels: ["INBOX"],
        gmailTab: "Updates",
      }),
    ).toBe("Other");

    expect(
      classifySubtype({
        id: "5",
        from: "Billing Bot <noreply@shop-example.com>",
        subject: "Your receipt for order #48291",
        snippet: "Thanks for your purchase",
        labels: ["INBOX", "CATEGORY_PURCHASES"],
      }),
    ).toBe("Receipts");
  });

  it("clusters fixture Amazon samples into subtype rows", () => {
    const amazon = FIXTURES.filter((m) =>
      /amazon\.example\.com/i.test(m.from),
    ).map(({ bodyText: _b, to: _t, ...summary }) => summary as MessageSummary);
    expect(amazon.length).toBeGreaterThanOrEqual(5);

    const groups = clusterBySender(amazon);
    const bySubtype = Object.fromEntries(
      groups.map((g) => [g.subtype, g.count] as const),
    );
    expect(bySubtype.Orders).toBeGreaterThanOrEqual(2);
    expect(bySubtype.Shipping).toBeGreaterThanOrEqual(2);
    expect(bySubtype["Promo/Marketing"]).toBeGreaterThanOrEqual(1);
    expect(bySubtype.Other).toBeGreaterThanOrEqual(1);

    // Same display brand across local-parts.
    expect(new Set(groups.map((g) => g.displayName)).size).toBe(1);
    expect(groups.every((g) => g.domain === "amazon.example.com")).toBe(true);
  });

  it("extracts http unsubscribe URLs (link-first)", () => {
    expect(
      extractListUnsubscribeUrl(
        "<mailto:u@example.com>, <https://unsub.example.com/x>",
      ),
    ).toBe("https://unsub.example.com/x");
    expect(extractListUnsubscribeUrl("<mailto:only@example.com>")).toBeNull();
  });
});

describe("bulk delete updates persisted board (group-sized)", () => {
  it("deletes multiple Amazon promo/order cards and persists board", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "pa-sender-bulk-"));
    const config = loadConfig({
      AUTH_TOKEN: "test-token-1234",
      MAIL_MODE: "fixture",
      DATA_DIR: dataDir,
      DIGEST_ENABLED: "false",
      ALLOW_WRITE_ACTIONS: "true",
      WRITE_DRY_RUN: "false",
      MAIL_SCOPE: "all",
      MAIL_FETCH_LIMIT: "200",
    } as NodeJS.ProcessEnv);
    expect(config.MAIL_FETCH_LIMIT).toBe(200);

    const mail = createMailServices(config);
    const triage = createTriageTools(mail, config, createHeuristicLlm());
    const digest = startDigestScheduler(config, triage);
    const actions = createMailActions(config, mail);
    const server = createAppServer({ config, mail, triage, digest, actions });
    const port = await listen(server);
    const cookie = cookieHeader(config.AUTH_TOKEN);

    try {
      const triageRes = await triage.triageMailbox("gmail", undefined, {
        scope: "all",
      });
      expect(triageRes.groups?.length).toBeGreaterThan(0);

      const amazonCards = triageRes.cards.filter((c) =>
        /amazon\.example\.com/i.test(c.from),
      );
      expect(amazonCards.length).toBeGreaterThanOrEqual(5);

      const shipping = amazonCards.filter((c) => c.senderSubtype === "Shipping");
      expect(shipping.length).toBeGreaterThanOrEqual(2);
      const beforeCount = triage.getLatestBoard()!.cards.length;

      const delRes = await fetch(`http://127.0.0.1:${port}/api/mail/delete`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          cookie,
        },
        body: JSON.stringify({
          items: shipping.map((c) => ({
            messageId: c.messageId,
            sender: c.from,
            subject: c.subject,
          })),
        }),
      });
      expect(delRes.status).toBe(200);
      const delBody = (await delRes.json()) as {
        ok: boolean;
        removedIds: string[];
        cards: { messageId: string }[];
      };
      expect(delBody.ok).toBe(true);
      for (const c of shipping) {
        expect(delBody.removedIds).toContain(c.messageId);
        expect(
          delBody.cards.some((x) => x.messageId === c.messageId),
        ).toBe(false);
      }

      const boardFile = join(config.stateDir, "latest-board.json");
      expect(existsSync(boardFile)).toBe(true);
      const saved = JSON.parse(readFileSync(boardFile, "utf8"));
      expect(saved.cards.length).toBe(beforeCount - shipping.length);
    } finally {
      await new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve())),
      );
    }
  });

  it("batch deletes a sender subtype (Delete N) via message UIDs", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "pa-sender-subtype-del-"));
    const config = loadConfig({
      AUTH_TOKEN: "test-token-1234",
      MAIL_MODE: "fixture",
      DATA_DIR: dataDir,
      DIGEST_ENABLED: "false",
      ALLOW_WRITE_ACTIONS: "true",
      WRITE_DRY_RUN: "false",
      MAIL_SCOPE: "all",
      MAIL_FETCH_LIMIT: "200",
    } as NodeJS.ProcessEnv);

    const mail = createMailServices(config);
    const triage = createTriageTools(mail, config, createHeuristicLlm());
    const digest = startDigestScheduler(config, triage);
    const actions = createMailActions(config, mail);
    const server = createAppServer({ config, mail, triage, digest, actions });
    const port = await listen(server);
    const cookie = cookieHeader(config.AUTH_TOKEN);

    try {
      const triageRes = await triage.triageMailbox("gmail", undefined, {
        scope: "all",
      });
      const promo = triageRes.cards.filter(
        (c) =>
          /amazon\.example\.com/i.test(c.from) &&
          c.senderSubtype === "Promo/Marketing",
      );
      expect(promo.length).toBeGreaterThanOrEqual(1);
      const before = triage.getLatestBoard()!.cards.length;

      const delRes = await fetch(`http://127.0.0.1:${port}/api/mail/delete`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          cookie,
        },
        body: JSON.stringify({
          items: promo.map((c) => ({
            messageId: c.messageId,
            sender: c.from,
            subject: c.subject,
          })),
        }),
      });
      expect(delRes.status).toBe(200);
      const delBody = (await delRes.json()) as {
        ok: boolean;
        removedIds: string[];
        cards: { messageId: string; senderSubtype?: string }[];
      };
      expect(delBody.ok).toBe(true);
      expect(delBody.removedIds.length).toBe(promo.length);
      for (const c of promo) {
        expect(delBody.removedIds).toContain(c.messageId);
        expect(delBody.cards.some((x) => x.messageId === c.messageId)).toBe(
          false,
        );
      }
      expect(delBody.cards.length).toBe(before - promo.length);
      expect(
        delBody.cards.filter(
          (c) =>
            /amazon\.example\.com/i.test(
              triageRes.cards.find((t) => t.messageId === c.messageId)?.from ||
                "",
            ) && c.senderSubtype === "Promo/Marketing",
        ).length,
      ).toBe(0);
    } finally {
      await new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve())),
      );
    }
  });

  it("rejects sender group keys as delete messageIds", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "pa-sender-bad-id-"));
    const config = loadConfig({
      AUTH_TOKEN: "test-token-1234",
      MAIL_MODE: "fixture",
      DATA_DIR: dataDir,
      DIGEST_ENABLED: "false",
      ALLOW_WRITE_ACTIONS: "true",
      WRITE_DRY_RUN: "false",
      MAIL_SCOPE: "all",
    } as NodeJS.ProcessEnv);

    const mail = createMailServices(config);
    const triage = createTriageTools(mail, config, createHeuristicLlm());
    const digest = startDigestScheduler(config, triage);
    const actions = createMailActions(config, mail);
    const server = createAppServer({ config, mail, triage, digest, actions });
    const port = await listen(server);
    const cookie = cookieHeader(config.AUTH_TOKEN);

    try {
      await triage.triageMailbox("gmail", undefined, { scope: "all" });
      const before = triage.getLatestBoard()!.cards.length;

      const delRes = await fetch(`http://127.0.0.1:${port}/api/mail/delete`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          cookie,
        },
        body: JSON.stringify({
          items: [
            {
              messageId: "amazon|amazon.example.com|Promo/Marketing",
              sender: "Amazon",
              subject: "group key should fail",
            },
          ],
        }),
      });
      expect(delRes.status).toBe(400);
      const delBody = (await delRes.json()) as {
        error: string;
        badIds?: string[];
      };
      expect(delBody.error).toMatch(/message UID/i);
      expect(delBody.badIds?.[0]).toContain("|");
      expect(triage.getLatestBoard()!.cards.length).toBe(before);
    } finally {
      await new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve())),
      );
    }
  });

  it("mid-triage trash stays off the final saved board", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "pa-sender-race-"));
    const config = loadConfig({
      AUTH_TOKEN: "test-token-1234",
      MAIL_MODE: "fixture",
      DATA_DIR: dataDir,
      DIGEST_ENABLED: "false",
      ALLOW_WRITE_ACTIONS: "true",
      WRITE_DRY_RUN: "false",
      MAIL_SCOPE: "all",
      MAIL_FETCH_LIMIT: "200",
    } as NodeJS.ProcessEnv);

    const mail = createMailServices(config);
    const triage = createTriageTools(mail, config, createHeuristicLlm());

    let victimId: string | null = null;

    const result = await triage.triageMailbox(
      "gmail",
      (update) => {
        if (victimId || typeof update === "string") return;
        const cards = Array.isArray(update.cards) ? update.cards : [];
        if (cards.length < 3) return;
        const victim =
          cards.find((c) => /amazon\.example\.com/i.test(c.from)) || cards[0];
        if (!victim) return;
        victimId = victim.messageId;
        // Simulate a Trash write that lands while classify/sort is still running.
        // Audit must be visible synchronously so omitSuppressedCards can drop it.
        appendFileSync(
          join(config.stateDir, "audit.jsonl"),
          `${JSON.stringify({
            id: "mid-triage-test",
            at: new Date().toISOString(),
            action: "trash",
            messageId: victim.messageId,
            sender: victim.from,
            subject: victim.subject,
            mailbox: "gmail",
          })}\n`,
          "utf8",
        );
        triage.removeCardsFromBoard([victim.messageId]);
      },
      { scope: "all" },
    );

    expect(victimId).toBeTruthy();
    expect(result.cards.some((c) => c.messageId === victimId)).toBe(false);
    expect(
      triage.getLatestBoard()!.cards.some((c) => c.messageId === victimId),
    ).toBe(false);
  });
});

describe("sender rollup for collapsed Sender Search list", () => {
  it("rolls Amazon subtype rows into one sender with nested subjects", () => {
    const amazon = FIXTURES.filter((m) =>
      /amazon\.example\.com/i.test(m.from),
    ).map(({ bodyText: _b, to: _t, ...summary }) => summary as MessageSummary);
    const rollups = rollupBySender(amazon);
    expect(rollups.length).toBe(1);
    expect(rollups[0]!.displayName).toBe("Amazon");
    expect(rollups[0]!.count).toBe(amazon.length);
    expect(rollups[0]!.subtypes.length).toBeGreaterThanOrEqual(3);
    const subjects = rollups[0]!.subtypes.flatMap((s) => s.subjects);
    expect(subjects.length).toBe(amazon.length);
  });

  it("labels Google family as brand-level Google (not product lines)", () => {
    expect(
      preferBrandDisplayName(
        ["Google Business Profile", "Google Photos", "Google"],
        "google",
        "google.com",
      ),
    ).toBe("Google");

    const msgs = [
      {
        id: "g1",
        from: "Google Business Profile <noreply-gbp@google.com>",
        subject: "Your receipt for order #9",
        snippet: "payment received",
        labels: ["INBOX", "CATEGORY_PURCHASES"],
        gmailTab: "Updates" as const,
      },
      {
        id: "g2",
        from: "Google Photos <noreply-photos@google.com>",
        subject: "New memories waiting",
        snippet: "See what's new",
        labels: ["INBOX", "CATEGORY_UPDATES"],
        gmailTab: "Updates" as const,
      },
      {
        id: "g3",
        from: "Google Pay <googlepay-noreply@google.com>",
        subject: "Flash sale ends tonight — shop now",
        snippet: "Deal inside",
        labels: ["INBOX", "CATEGORY_PROMOTIONS"],
        hasListUnsubscribe: true,
        gmailTab: "Promotions" as const,
      },
      {
        id: "g4",
        from: "Google <no-reply@accounts.google.com>",
        subject: "Security alert",
        snippet: "New sign-in",
        labels: ["INBOX"],
        gmailTab: "Updates" as const,
      },
    ];
    for (const m of msgs) {
      expect(parseSender(m.from).key).toBe("google|google.com");
      expect(parseSender(m.from).displayName).toBe("Google");
    }
    const rollups = rollupBySender(msgs, { bucketLowVolume: false });
    expect(rollups.length).toBe(1);
    expect(rollups[0]!.displayName).toBe("Google");
    expect(rollups[0]!.count).toBe(4);
    const subtypes = rollups[0]!.subtypes.map((s) => s.subtype);
    expect(subtypes).toContain("Receipts");
    expect(subtypes).toContain("Promo/Marketing");
    expect(subtypes).toContain("Other");
  });

  it("merges Credit Karma display-name + domain/subdomain variants into one group", () => {
    expect(registrableDomain("email.creditkarma.com")).toBe("creditkarma.com");
    expect(registrableDomain("creditkarma.com")).toBe("creditkarma.com");

    const a = parseSender("Credit Karma <noreply@creditkarma.com>");
    const b = parseSender("Credit Karma <hello@email.creditkarma.com>");
    const c = parseSender("creditkarma.com <updates@mail.creditkarma.com>");
    expect(a.key).toBe(b.key);
    expect(a.key).toBe(c.key);
    expect(a.domain).toBe("creditkarma.com");

    const msgs = [
      {
        id: "ck1",
        from: "Credit Karma <noreply@creditkarma.com>",
        subject: "Your credit score update",
        snippet: "See what's new",
        labels: ["INBOX", "CATEGORY_UPDATES"],
        hasListUnsubscribe: true,
        gmailTab: "Updates" as const,
      },
      {
        id: "ck2",
        from: "Credit Karma <hello@email.creditkarma.com>",
        subject: "New card offers — shop now",
        snippet: "Limited deal",
        labels: ["INBOX", "CATEGORY_PROMOTIONS"],
        hasListUnsubscribe: true,
        gmailTab: "Promotions" as const,
      },
      {
        id: "ck3",
        from: "Credit Karma <news@mail.creditkarma.com>",
        subject: "Weekly money tips",
        snippet: "Newsletter digest",
        labels: ["INBOX", "CATEGORY_PROMOTIONS"],
        hasListUnsubscribe: true,
        listUnsubscribeUrl: "https://creditkarma.example/unsub",
        gmailTab: "Promotions" as const,
      },
    ];

    const rollups = rollupBySender(msgs, { bucketLowVolume: false });
    expect(rollups.length).toBe(1);
    expect(rollups[0]!.count).toBe(3);
    expect(rollups[0]!.displayName).toMatch(/credit karma/i);
    expect(rollups[0]!.domain).toBe("creditkarma.com");
    expect(rollups[0]!.subtypes.length).toBeGreaterThanOrEqual(1);
  });

  it("ranks cleanup candidates above occasional 1–2 email senders", () => {
    const msgs = [
      {
        id: "p1",
        from: "Deal Bot <noreply@deals.example.com>",
        subject: "Flash sale ends tonight",
        snippet: "Shop now 50% off",
        labels: ["INBOX", "CATEGORY_PROMOTIONS"],
        hasListUnsubscribe: true,
        gmailTab: "Promotions" as const,
        category: "Delete",
        action: "delete",
      },
      {
        id: "p2",
        from: "Deal Bot <noreply@deals.example.com>",
        subject: "More deals for you",
        snippet: "Coupon inside",
        labels: ["INBOX", "CATEGORY_PROMOTIONS"],
        hasListUnsubscribe: true,
        gmailTab: "Promotions" as const,
        category: "Delete",
        action: "delete",
      },
      {
        id: "p3",
        from: "Deal Bot <noreply@deals.example.com>",
        subject: "Last chance sale",
        snippet: "Shop now",
        labels: ["INBOX", "CATEGORY_PROMOTIONS"],
        hasListUnsubscribe: true,
        gmailTab: "Promotions" as const,
        category: "Delete",
        action: "delete",
      },
      {
        id: "s1",
        from: "Sam Friend <sam@gmail.com>",
        subject: "Dinner Friday?",
        snippet: "Let me know",
        labels: ["INBOX"],
        gmailTab: "Primary" as const,
      },
      {
        id: "n1",
        from: "Nora Neighbor <nora@example.net>",
        subject: "Quick hello",
        snippet: "Hope you're well",
        labels: ["INBOX"],
        gmailTab: "Primary" as const,
      },
      {
        id: "n2",
        from: "Nora Neighbor <nora@example.net>",
        subject: "One more thing",
        snippet: "Tiny follow-up",
        labels: ["INBOX"],
        gmailTab: "Primary" as const,
      },
    ];

    const promoScore = scoreCleanupCandidate({
      count: 3,
      hasListUnsubscribe: true,
      deleteCount: 3,
      promoCount: 3,
      bulkFrom: true,
    });
    const soloScore = scoreCleanupCandidate({
      count: 1,
      hasListUnsubscribe: false,
      deleteCount: 0,
      promoCount: 0,
    });
    const duoScore = scoreCleanupCandidate({
      count: 2,
      hasListUnsubscribe: false,
      deleteCount: 0,
      promoCount: 0,
    });
    expect(promoScore).toBeGreaterThan(soloScore);
    expect(promoScore).toBeGreaterThan(duoScore);

    const rollups = rollupBySender(msgs);
    expect(rollups[0]!.displayName).toMatch(/deal bot/i);
    expect(rollups[0]!.count).toBe(3);
    const bucket = rollups.find((r) => r.key === LOW_VOLUME_BUCKET_KEY);
    expect(bucket).toBeTruthy();
    expect(bucket!.displayName).toBe("Occasional senders");
    expect(bucket!.count).toBe(3);
    expect(bucket!.isLowVolumeBucket).toBe(true);
  });

  it("sorts brand masters and nested subtypes by email count, largest first", () => {
    const google = (id: string, from: string, subject: string, extra: Record<string, unknown> = {}) => ({
      id,
      from,
      subject,
      snippet: subject,
      labels: ["INBOX"],
      gmailTab: "Updates" as const,
      ...extra,
    });

    const msgs = [
      // Google: 6 total — Other 3, Promo 2, Receipts 1
      google("g-o1", "Google <no-reply@accounts.google.com>", "Security alert"),
      google("g-o2", "Google Photos <noreply-photos@google.com>", "New memories waiting"),
      google("g-o3", "Google <no-reply@accounts.google.com>", "Storage almost full"),
      google(
        "g-p1",
        "Google Pay <googlepay-noreply@google.com>",
        "Flash sale ends tonight — shop now",
        {
          labels: ["INBOX", "CATEGORY_PROMOTIONS"],
          hasListUnsubscribe: true,
          gmailTab: "Promotions",
        },
      ),
      google(
        "g-p2",
        "Google <noreply@google.com>",
        "Last chance sale — shop now",
        {
          labels: ["INBOX", "CATEGORY_PROMOTIONS"],
          hasListUnsubscribe: true,
          gmailTab: "Promotions",
        },
      ),
      google("g-r1", "Google Business Profile <noreply-gbp@google.com>", "Your receipt for order #9", {
        snippet: "payment received",
        labels: ["INBOX", "CATEGORY_PURCHASES"],
      }),
      // Amazon: 4
      google("a1", "Amazon.com <auto-confirm@amazon.example.com>", "Your order #1"),
      google("a2", "Amazon.com <auto-confirm@amazon.example.com>", "Your order #2"),
      google("a3", "Amazon.com <shipment-tracking@amazon.example.com>", "Your package was delivered"),
      google("a4", "Amazon.com <account-update@amazon.example.com>", "New sign-in to your Amazon account"),
      // Name-tie brands with 3 emails each (featured via volume)
      google("n1", "Netflix <noreply@netflix.example.com>", "New sign-in"),
      google("n2", "Netflix <noreply@netflix.example.com>", "Payment received"),
      google("n3", "Netflix <noreply@netflix.example.com>", "Your profile was updated"),
      google("y1", "YouTube <noreply@youtube.example.com>", "New comment"),
      google("y2", "YouTube <noreply@youtube.example.com>", "Channel update"),
      google("y3", "YouTube <noreply@youtube.example.com>", "Weekly recap"),
      // Microsoft: 1 featured promo (count 1 stays visible via List-Unsubscribe).
      google("m1", "Microsoft <noreply@microsoft.example.com>", "Flash sale ends tonight — shop now", {
        labels: ["INBOX", "CATEGORY_PROMOTIONS"],
        hasListUnsubscribe: true,
        gmailTab: "Promotions",
      }),
    ];

    expect(compareByCountDescThenName(6, 4, "Google", "Amazon")).toBeLessThan(0);
    expect(compareByCountDescThenName(3, 3, "Netflix", "YouTube")).toBeLessThan(0);

    const rollups = rollupBySender(msgs, { bucketLowVolume: false });
    expect(rollups.map((r) => r.displayName)).toEqual([
      "Google",
      "Amazon",
      "Netflix",
      "YouTube",
      "Microsoft",
    ]);
    expect(rollups.map((r) => r.count)).toEqual([6, 4, 3, 3, 1]);

    const googleRollup = rollups.find((r) => r.displayName === "Google")!;
    expect(googleRollup.subtypes.map((s) => [s.subtype, s.count])).toEqual([
      ["Other", 3],
      ["Promo/Marketing", 2],
      ["Receipts", 1],
    ]);

    const amazon = rollups.find((r) => r.displayName === "Amazon")!;
    expect(amazon.subtypes.map((s) => [s.subtype, s.count])).toEqual([
      ["Orders", 2],
      ["Other", 1],
      ["Shipping", 1],
    ]);

    // After a delete that drops Google from 6 → 3, Amazon (4) should lead.
    const afterDelete = rollupBySender(
      msgs.filter((m) => !["g-o1", "g-o2", "g-p1"].includes(m.id)),
      { bucketLowVolume: false },
    );
    expect(afterDelete.map((r) => [r.displayName, r.count])).toEqual([
      ["Amazon", 4],
      ["Google", 3],
      ["Netflix", 3],
      ["YouTube", 3],
      ["Microsoft", 1],
    ]);
    const googleAfter = afterDelete.find((r) => r.displayName === "Google")!;
    expect(googleAfter.subtypes.map((s) => [s.subtype, s.count])).toEqual([
      ["Other", 1],
      ["Promo/Marketing", 1],
      ["Receipts", 1],
    ]);

    const clustered = clusterBySender(msgs);
    const counts = clustered.map((g) => g.count);
    expect(counts).toEqual([...counts].sort((a, b) => b - a));
  });
});

describe("frontend by-sender helpers", () => {
  it("app.js includes Sender Search rollup view and mode switch", () => {
    const src = readFileSync(join(process.cwd(), "public/app.js"), "utf8");
    expect(src).toMatch(/rollupCardsBySender/);
    expect(src).toMatch(/registrableDomainClient/);
    expect(src).toMatch(/scoreCleanupClient/);
    expect(src).toMatch(/compareByCountDescThenNameClient/);
    expect(src).toMatch(
      /featured\.sort\(\(a, b\) =>\s*compareByCountDescThenNameClient\(\s*a\.cards\.length,\s*b\.cards\.length,/s,
    );
    expect(src).not.toMatch(
      /featured\.sort\(\(a, b\) => \{\s*if \(b\.cleanupScore !== a\.cleanupScore\)/s,
    );
    expect(src).toMatch(/Occasional senders/);
    expect(src).toMatch(/1–2 emails/);
    expect(src).toMatch(/runTriageBatch/);
    expect(src).toMatch(/Load more/);
    expect(src).toMatch(/Loaded \$\{loadedN\}/);
    expect(src).toMatch(/on board/);
    expect(src).toMatch(/data-group-delete/);
    expect(src).toMatch(/data-subtype-delete/);
    expect(src).toMatch(/data-mail-check/);
    expect(src).toMatch(/data-mail-expand/);
    expect(src).toMatch(/preferBrandDisplayNameClient/);
    expect(src).toMatch(/selectedMessageIds/);
    expect(src).toMatch(/removedMessageIds/);
    expect(src).toMatch(/isBoardBusy/);
    expect(src).toMatch(/isMailMessageId/);
    expect(src).toMatch(/guardSenderDelete/);
    expect(src).toMatch(/boardView/);
    expect(src).toMatch(/boardTwo\.hidden/);
    expect(src).toMatch(/boardSender\.hidden/);
    expect(src).toMatch(/ensureSenderSearchFetchLimit/);
    expect(src).toMatch(/setConnStatus/);
    expect(src).toMatch(/source:\s*"fetch"/);
    expect(src).toMatch(/selectedBoardTabs/);
    expect(src).toMatch(/cardsForVisibleTabs/);
    expect(src).toMatch(/tabs:\s*senderTabs/);
    const html = readFileSync(join(process.cwd(), "public/index.html"), "utf8");
    expect(html).toMatch(/>Sender Search</);
    expect(html).toMatch(/>Keep \/ Delete</);
    expect(html).toMatch(/id="board-sender"/);
    expect(html).toMatch(/id="btn-load-next-batch"/);
    expect(html).toMatch(/Load more/);
    expect(html).toMatch(/id="mailbox-stats"/);
    expect(html).toMatch(/Occasional senders/);
    expect(html).toMatch(/id="sender-selection-bar"/);
    expect(html).toMatch(/id="btn-sender-delete-selected"/);
    expect(html).toMatch(/id="board-two"/);
    expect(html).toMatch(/id="delete-confirm"/);
    expect(html).toMatch(/multi-select Gmail tabs/);
    expect(html).not.toMatch(/>By sender</);
    const css = readFileSync(join(process.cwd(), "public/styles.css"), "utf8");
    expect(css).toMatch(/\.kanban(?:-two)?\[hidden\]/);
    expect(css).toMatch(/\.sender-board\[hidden\]/);
    expect(css).toMatch(/display:\s*none\s*!important/);
    expect(css).toMatch(/\.sender-group-low/);
    expect(css).toMatch(/\.sender-mail-preview/);
    expect(css).toMatch(/\.sender-selection-bar/);
    expect(css).toMatch(/\.sender-load-more/);
    expect(css).toMatch(/\.gmail-tab-bar\.multi-select/);
    expect(css).toMatch(/@media \(max-width:\s*720px\)/);
    expect(css).toMatch(/sender-group-head/);
    // Mobile Sender Search: wrap brand/subtype names instead of clipping.
    expect(css).toMatch(
      /\.sender-group-title-row\s*\{[^}]*flex-wrap:\s*wrap/s,
    );
    expect(css).toMatch(
      /@media \(max-width:\s*720px\)\s*\{[\s\S]*?\.sender-group-title\s*\{[\s\S]*?white-space:\s*normal[\s\S]*?overflow-wrap:\s*anywhere/,
    );
    expect(css).toMatch(
      /@media \(max-width:\s*720px\)\s*\{[\s\S]*?\.sender-group-meta\s*\{[\s\S]*?flex:\s*1\s+1\s+100%/,
    );
    expect(css).toMatch(/\.sender-subtype-label\s*\{[^}]*overflow-wrap:\s*anywhere/s);
    expect(src).toMatch(/sender-subtype-label" title="/);
  });

  it("fixture provider exposes Amazon listUnsubscribeUrl on promo", async () => {
    const gmail = createFixtureProvider("gmail");
    const msgs = (
      await gmail.listMessages({ scope: "promotions", limit: 100 })
    ).messages;
    const amazonPromo = msgs.find((m) =>
      /store-news@amazon\.example\.com/i.test(m.from),
    );
    expect(amazonPromo?.hasListUnsubscribe).toBe(true);
    expect(amazonPromo?.listUnsubscribeUrl).toMatch(/^https?:\/\//);
  });
});
