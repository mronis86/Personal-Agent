import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { computeBatchHasMore } from "../src/agent/triage.js";

describe("computeBatchHasMore (Load more gating)", () => {
  it("single-tab: full page ⇒ hasMore even when many would later be suppressed", () => {
    const listed = Array.from({ length: 200 }, (_, i) => ({
      gmailTab: "Primary" as const,
      id: `m${i}`,
    }));
    expect(
      computeBatchHasMore({
        listedMessages: listed,
        pageLimit: 200,
        multiTab: false,
      }),
    ).toBe(true);
  });

  it("single-tab: short page ⇒ exhausted (no Load more)", () => {
    expect(
      computeBatchHasMore({
        listedMessages: Array.from({ length: 47 }, () => ({
          gmailTab: "Primary",
        })),
        pageLimit: 200,
        multiTab: false,
      }),
    ).toBe(false);
  });

  it("short opening Days page ⇒ hasMore (Load more walks past Days)", () => {
    expect(
      computeBatchHasMore({
        listedMessages: Array.from({ length: 47 }, () => ({
          gmailTab: "Primary",
        })),
        pageLimit: 200,
        multiTab: false,
        usedOpeningLookback: true,
      }),
    ).toBe(true);
  });

  it("empty opening Days page ⇒ hasMore so Load more can try all-time", () => {
    expect(
      computeBatchHasMore({
        listedMessages: [],
        pageLimit: 200,
        multiTab: false,
        usedOpeningLookback: true,
      }),
    ).toBe(true);
  });

  it("does not use post-suppress card count — listed 200 still hasMore if pageLimit 200", () => {
    // Regression: old code used cards.length after Trash filter, so 150 on
    // board after deleting 50 of a full 200 page wrongly set hasMore=false.
    const listed = Array.from({ length: 200 }, () => ({
      gmailTab: "Primary" as const,
    }));
    expect(
      computeBatchHasMore({
        listedMessages: listed,
        pageLimit: 200,
        multiTab: false,
      }),
    ).toBe(true);
  });

  it("multi-tab: any one full tab ⇒ hasMore", () => {
    const listed = [
      ...Array.from({ length: 200 }, () => ({ gmailTab: "Primary" as const })),
      ...Array.from({ length: 12 }, () => ({
        gmailTab: "Promotions" as const,
      })),
    ];
    expect(
      computeBatchHasMore({
        listedMessages: listed,
        pageLimit: 200,
        multiTab: true,
      }),
    ).toBe(true);
  });

  it("multi-tab: no tab filled pageLimit ⇒ exhausted even if total > pageLimit", () => {
    const listed = [
      ...Array.from({ length: 120 }, () => ({ gmailTab: "Primary" as const })),
      ...Array.from({ length: 120 }, () => ({
        gmailTab: "Promotions" as const,
      })),
    ];
    expect(
      computeBatchHasMore({
        listedMessages: listed,
        pageLimit: 200,
        multiTab: true,
      }),
    ).toBe(false);
  });

  it("classic all-tabs uses small per-tab pageLimit", () => {
    const listed = [
      ...Array.from({ length: 25 }, () => ({ gmailTab: "Primary" as const })),
      ...Array.from({ length: 10 }, () => ({ gmailTab: "Social" as const })),
    ];
    expect(
      computeBatchHasMore({
        listedMessages: listed,
        pageLimit: 25,
        multiTab: true,
      }),
    ).toBe(true);
    expect(
      computeBatchHasMore({
        listedMessages: listed.slice(0, 20),
        pageLimit: 25,
        multiTab: true,
      }),
    ).toBe(false);
  });
});

describe("Load more UI guards", () => {
  it("enables Load more without requiring boardN > 0; explains exhaustion", () => {
    const js = readFileSync(join(process.cwd(), "public/app.js"), "utf8");
    expect(js).toMatch(/moreAvailable && !busy/);
    expect(js).not.toMatch(/triageHasMore && !busy && boardN > 0/);
    expect(js).toMatch(/Load more · \$\{lim\}/);
    expect(js).toMatch(/Loaded \$\{loadedN\}\$\{ofUnread\} · Load more/);
    expect(js).toMatch(/no more matching UIDs in selected tabs|No more in selected tabs/);
    expect(js).toMatch(/statsSuggestMoreMail/);
    expect(js).toMatch(/excludeMessageIds/);
    // Must not blame the opening Days window when the UID walk is empty.
    expect(js).not.toMatch(/no more in selected tabs for this Days window/);
    expect(js).not.toMatch(/widen Days to include older mail/);
    expect(js).toMatch(/nextBeforeUid|fetchBeforeUid/);
    expect(js).toMatch(/board\.hasMore/);
    expect(js).toMatch(/board\.nextOffset/);
    expect(js).toMatch(/btn-load-next-batch-foot|btnLoadNextBatchFoot/);
  });

  it("shared Load next bar + Sender Search foot bar after the group list", () => {
    const html = readFileSync(
      join(process.cwd(), "public/index.html"),
      "utf8",
    );
    expect(html).toMatch(/id="inbox-batch-bar"/);
    expect(html).toMatch(/id="btn-load-next-batch"/);
    expect(html).toMatch(/id="btn-load-next-batch-foot"/);
    expect(html).toMatch(/id="sender-batch-bar-foot"/);
    const footIdx = html.indexOf('id="sender-batch-bar-foot"');
    const listIdx = html.indexOf('id="sender-group-list"');
    expect(footIdx).toBeGreaterThan(listIdx);
  });
});
