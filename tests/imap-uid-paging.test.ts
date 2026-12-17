import { describe, expect, it } from "vitest";
import {
  buildTabSearchGmraw,
  collectUidsForPage,
  isAppendPage,
  pageUidsAscending,
} from "../src/mail/gmail-imap.js";
import { computeBatchHasMore } from "../src/agent/triage.js";

/** Ascending UIDs 1..n simulating a large Primary unread pile. */
function ascendingUids(n: number): number[] {
  return Array.from({ length: n }, (_, i) => i + 1);
}

/**
 * Simulate Gmail X-GM-RAW SEARCH truncation: each round only returns the
 * newest `cap` matches at or below the UID ceiling.
 */
function truncatedSearch(
  allAsc: number[],
  cap: number,
): (uidCeiling: number | undefined) => Promise<number[]> {
  return async (uidCeiling) => {
    const pool =
      uidCeiling == null
        ? allAsc
        : allAsc.filter((u) => u <= uidCeiling);
    return pageUidsAscending(pool, cap, 0);
  };
}

describe("pageUidsAscending", () => {
  it("pages newest-first across a 6000-UID mailbox", () => {
    const all = ascendingUids(6000);
    const page0 = pageUidsAscending(all, 200, 0);
    expect(page0).toHaveLength(200);
    expect(page0[0]).toBe(5801);
    expect(page0[199]).toBe(6000);

    const page1 = pageUidsAscending(all, 200, 200);
    expect(page1).toHaveLength(200);
    expect(page1[0]).toBe(5601);
    expect(page1[199]).toBe(5800);

    const pageLast = pageUidsAscending(all, 200, 5800);
    expect(pageLast).toHaveLength(200);
    expect(pageLast[0]).toBe(1);
    expect(pageLast[199]).toBe(200);

    const pastEnd = pageUidsAscending(all, 200, 6000);
    expect(pastEnd).toHaveLength(0);
  });
});

describe("collectUidsForPage (truncated SEARCH + Load more)", () => {
  it("first full page of 200 from 6000 unread still pageFull when SEARCH caps at 250", async () => {
    const all = ascendingUids(6000);
    const { uids, pageFull } = await collectUidsForPage({
      limit: 200,
      offset: 0,
      searchRound: truncatedSearch(all, 250),
    });
    expect(uids).toHaveLength(200);
    expect(uids[0]).toBe(5801);
    expect(uids[199]).toBe(6000);
    expect(pageFull).toBe(true);
    expect(
      computeBatchHasMore({
        listedMessages: uids.map(() => ({ gmailTab: "Primary" })),
        pageLimit: 200,
        multiTab: false,
      }),
    ).toBe(true);
  });

  it("count offset alone against a truncated SEARCH falsely exhausts — beforeUid continues", async () => {
    const all = ascendingUids(6000);
    const search = truncatedSearch(all, 250);

    // Bug shape: only one SEARCH window of 250, offset=200 → 50 left → short page.
    const broken = await collectUidsForPage({
      limit: 200,
      offset: 200,
      maxRounds: 1, // single SEARCH, no ceiling walk
      searchRound: search,
    });
    expect(broken.uids.length).toBeLessThan(200);
    expect(broken.pageFull).toBe(false);

    // Fix: walk UID ceilings (default maxRounds) until the next full page.
    const page1 = await collectUidsForPage({
      limit: 200,
      offset: 200,
      searchRound: search,
    });
    expect(page1.uids).toHaveLength(200);
    expect(page1.pageFull).toBe(true);
    expect(page1.uids[199]).toBeLessThan(page1.uids[0]! + 200);

    // Preferred Load more path: beforeUid = min of prior page.
    const priorMin = 5801;
    const pageViaCursor = await collectUidsForPage({
      limit: 200,
      beforeUid: priorMin,
      searchRound: search,
    });
    expect(pageViaCursor.uids).toHaveLength(200);
    expect(pageViaCursor.pageFull).toBe(true);
    expect(Math.max(...pageViaCursor.uids)).toBeLessThan(priorMin);
  });

  it("successive beforeUid pages walk until IMAP returns a short page", async () => {
    const all = ascendingUids(650); // a bit over 3×200
    const search = truncatedSearch(all, 250);
    const pages: number[][] = [];
    let beforeUid: number | undefined;
    let pageFull = true;
    let guard = 0;

    while (pageFull && guard < 10) {
      guard += 1;
      const page = await collectUidsForPage({
        limit: 200,
        beforeUid,
        searchRound: search,
      });
      pages.push(page.uids);
      pageFull = page.pageFull;
      if (page.uids.length) {
        beforeUid = Math.min(...page.uids);
      }
    }

    expect(pages.length).toBeGreaterThanOrEqual(3);
    expect(pages[0]).toHaveLength(200);
    expect(pages[1]).toHaveLength(200);
    expect(pages[2]!.length).toBeGreaterThan(0);
    // Last page (or the one after the last full) is short / empty ⇒ stop.
    expect(pageFull).toBe(false);

    const seen = new Set(pages.flat());
    expect(seen.size).toBe(pages.flat().length); // no dupes across pages
    expect(seen.size).toBe(650);
  });

  it("truly exhausted lookback (only 47 matches) ⇒ not pageFull", async () => {
    const all = ascendingUids(47);
    const { uids, pageFull } = await collectUidsForPage({
      limit: 200,
      searchRound: truncatedSearch(all, 250),
    });
    expect(uids).toHaveLength(47);
    expect(pageFull).toBe(false);
    expect(
      computeBatchHasMore({
        listedMessages: uids.map(() => ({ gmailTab: "Primary" })),
        pageLimit: 200,
        multiTab: false,
      }),
    ).toBe(false);
  });
});

describe("opening Days window vs append UID walk", () => {
  it("isAppendPage only after offset, beforeUid, or excludeUids", () => {
    expect(isAppendPage({})).toBe(false);
    expect(isAppendPage({ offset: 0 })).toBe(false);
    expect(isAppendPage({ offset: 200 })).toBe(true);
    expect(isAppendPage({ beforeUid: 5801 })).toBe(true);
    expect(isAppendPage({ offset: 0, beforeUid: 1 })).toBe(false);
    expect(isAppendPage({ excludeUids: [10, 11] })).toBe(true);
  });

  it("first page gmraw includes newer_than; append / all-time omit it", () => {
    const opening = buildTabSearchGmraw({
      tab: "Primary",
      lookbackDays: 14,
    });
    expect(opening).toMatch(/^newer_than:14d /);
    expect(opening).toContain("in:inbox");
    expect(opening).toContain("category:primary");

    const append = buildTabSearchGmraw({
      tab: "Primary",
      lookbackDays: null,
    });
    expect(append).not.toMatch(/newer_than/);
    expect(append).toBe("in:inbox category:primary");

    // Opening page with Days cleared (Sender Search default) = all-time.
    const allTime = buildTabSearchGmraw({
      tab: "Primary",
      lookbackDays: 0,
    });
    expect(allTime).not.toMatch(/newer_than/);
    expect(allTime).toBe("in:inbox category:primary");

    const withQuery = buildTabSearchGmraw({
      tab: "Promotions",
      lookbackDays: null,
      query: "unsubscribe",
    });
    expect(withQuery).not.toMatch(/newer_than/);
    expect(withQuery).toContain("category:promotions");
    expect(withQuery).toContain("(unsubscribe)");
  });

  it("Load more beforeUid continues past a day-capped first SEARCH window", async () => {
    // Simulate: opening Days window only sees UIDs 5801..6000; older unread
    // 1..5800 exist outside that window. Append must search without the day
    // filter so beforeUid can walk them.
    const inLookback = ascendingUids(6000).filter((u) => u >= 5801);
    const allInbox = ascendingUids(6000);

    const opening = await collectUidsForPage({
      limit: 200,
      searchRound: truncatedSearch(inLookback, 250),
    });
    expect(opening.uids).toHaveLength(200);
    expect(opening.pageFull).toBe(true);
    const priorMin = Math.min(...opening.uids);

    // Bug shape: re-apply lookback on append → only UIDs still in the day
    // window below priorMin → empty → false exhaustion.
    const dayCappedAppend = await collectUidsForPage({
      limit: 200,
      beforeUid: priorMin,
      searchRound: truncatedSearch(inLookback, 250),
    });
    expect(dayCappedAppend.uids).toHaveLength(0);
    expect(dayCappedAppend.pageFull).toBe(false);

    // Fix: append search has no day filter (full inbox UID set).
    const append = await collectUidsForPage({
      limit: 200,
      beforeUid: priorMin,
      searchRound: truncatedSearch(allInbox, 250),
    });
    expect(append.uids).toHaveLength(200);
    expect(append.pageFull).toBe(true);
    expect(Math.max(...append.uids)).toBeLessThan(priorMin);
  });

  it("beforeUid that filters an entire truncated SEARCH window still walks older", async () => {
    // Gmail often re-returns the newest window even when a UID ceiling was
    // requested. Old code treated added===0 as exhausted → false end.
    const all = ascendingUids(6000);
    const newestWindow = all.filter((u) => u >= 5751); // 250 newest
    const search = async (uidCeiling: number | undefined) => {
      if (uidCeiling == null || uidCeiling >= 6000) {
        return pageUidsAscending(newestWindow, 250, 0);
      }
      // Honor ceiling once the walker advances past the newest window.
      return pageUidsAscending(
        all.filter((u) => u <= uidCeiling),
        250,
        0,
      );
    };

    const priorMin = 5801;
    const page = await collectUidsForPage({
      limit: 200,
      beforeUid: priorMin,
      searchRound: search,
    });
    expect(page.uids).toHaveLength(200);
    expect(page.pageFull).toBe(true);
    expect(Math.max(...page.uids)).toBeLessThan(priorMin);
  });
});

describe("exclude-board new-then-older fill", () => {
  it("skips board UIDs and fills with new arrivals then older mail", async () => {
    // Board had 10 (5991..6000), deleted 3 → 7 remain on board.
    // Next fetch of 10 should take new arrivals 6001..6005 first, then older
    // holes / continuum below the board (not re-pull the 7).
    const all = ascendingUids(6005);
    const onBoard = [5991, 5992, 5994, 5996, 5997, 5999, 6000]; // 7 remain
    const page = await collectUidsForPage({
      limit: 10,
      excludeUids: onBoard,
      searchRound: truncatedSearch(all, 250),
    });
    expect(page.uids).toHaveLength(10);
    expect(page.pageFull).toBe(true);
    for (const u of onBoard) {
      expect(page.uids).not.toContain(u);
    }
    // Newest not-on-board first: 6001..6005 plus deleted holes 5998,5995,5993
    // and/or older below 5991.
    expect(page.uids.filter((u) => u > 6000).sort((a, b) => a - b)).toEqual([
      6001, 6002, 6003, 6004, 6005,
    ]);
    const olderOrHoles = page.uids.filter((u) => u <= 6000);
    expect(olderOrHoles).toHaveLength(5);
    expect(olderOrHoles.every((u) => !onBoard.includes(u))).toBe(true);
  });

  it("hasMore stays true after a short opening Days page", () => {
    // Days window only had 47 matches; all-time unread is thousands.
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

  it("pageFull from IMAP collector forces hasMore even if listed is short", () => {
    expect(
      computeBatchHasMore({
        listedMessages: Array.from({ length: 12 }, () => ({
          gmailTab: "Primary",
        })),
        pageLimit: 200,
        multiTab: false,
        pageFull: true,
      }),
    ).toBe(true);
  });
});
