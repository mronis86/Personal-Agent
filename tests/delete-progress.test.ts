import { describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../src/config.js";
import { createMailServices } from "../src/mail/index.js";
import { createMailActions } from "../src/mail/actions.js";

describe("delete progress + undo batch merge", () => {
  it("merges chunked deletes into one Undo batch when undoBatchId matches", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "pa-del-prog-"));
    const config = loadConfig({
      AUTH_TOKEN: "test-token-1234",
      MAIL_MODE: "fixture",
      DATA_DIR: dataDir,
      ALLOW_WRITE_ACTIONS: "true",
      WRITE_DRY_RUN: "true",
      DIGEST_ENABLED: "false",
    } as NodeJS.ProcessEnv);

    const actions = createMailActions(config, createMailServices(config));
    const batchId = "undo-batch-chunk-test";

    const first = await actions.deleteMessages(
      [
        {
          messageId: "msg_fixture_017",
          sender: "MegaMart Deals <noreply@megamart-promo.example>",
          subject: "EXPIRED",
        },
      ],
      { undoBatchId: batchId },
    );
    expect(first.ok).toBe(true);
    expect(first.undoBatchId).toBe(batchId);

    const second = await actions.deleteMessages(
      [
        {
          messageId: "msg_fixture_018",
          sender: "Promo <noreply@example.com>",
          subject: "Sale",
        },
      ],
      { undoBatchId: batchId },
    );
    expect(second.ok).toBe(true);
    expect(second.undoBatchId).toBe(batchId);
    expect(second.undoneAvailable).toBe(true);

    const undo = actions.getUndoBatch();
    expect(undo?.id).toBe(batchId);
    expect(undo?.items.length).toBe(2);
    expect(new Set(undo!.items.map((i) => i.messageId))).toEqual(
      new Set(["msg_fixture_017", "msg_fixture_018"]),
    );
  });

  it("replaces Undo batch when undoBatchId differs", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "pa-del-prog2-"));
    const config = loadConfig({
      AUTH_TOKEN: "test-token-1234",
      MAIL_MODE: "fixture",
      DATA_DIR: dataDir,
      ALLOW_WRITE_ACTIONS: "true",
      WRITE_DRY_RUN: "true",
      DIGEST_ENABLED: "false",
    } as NodeJS.ProcessEnv);

    const actions = createMailActions(config, createMailServices(config));

    await actions.deleteMessages(
      [
        {
          messageId: "msg_fixture_017",
          sender: "A",
          subject: "1",
        },
      ],
      { undoBatchId: "batch-a" },
    );
    await actions.deleteMessages(
      [
        {
          messageId: "msg_fixture_018",
          sender: "B",
          subject: "2",
        },
      ],
      { undoBatchId: "batch-b" },
    );

    const undo = actions.getUndoBatch();
    expect(undo?.id).toBe("batch-b");
    expect(undo?.items.map((i) => i.messageId)).toEqual(["msg_fixture_018"]);
  });

  it("UI shows delete progress copy and starts a server delete job", () => {
    const js = readFileSync(join(process.cwd(), "public/app.js"), "utf8");
    expect(js).toMatch(/\/api\/mail\/delete-async/);
    expect(js).toMatch(/\/api\/mail\/delete-job/);
    expect(js).toMatch(/\/api\/jobs\/current/);
    expect(js).toMatch(/resumeDeleteJobIfAny/);
    expect(js).toMatch(/resumeCurrentJobIfAny/);
    expect(js).toMatch(/Wait until delete finishes/);
    expect(js).toMatch(/Delete in progress/);
    expect(js).toMatch(/Wait for the current action to finish/);
    expect(js).toMatch(/phase: "delete"/);
    expect(js).toMatch(/Deleting \$\{/);
    expect(js).toMatch(/mode: "delete"/);
    expect(js).toMatch(/board-busy/);
    expect(js).toMatch(/function endBoardAction/);
    // Move/Keep clear busy before board paint so buttons are not stuck disabled.
    expect(js).toMatch(
      /Clear busy before paint so Move\/Delete\/Keep are not left stuck disabled/,
    );

    const css = readFileSync(join(process.cwd(), "public/styles.css"), "utf8");
    expect(css).toMatch(/work-spinner/);
    expect(css).toMatch(/work-indicator\.is-delete/);
    expect(css).toMatch(/@keyframes work-spin/);
    expect(css).toMatch(/#btn-delete-all/);
  });
});
