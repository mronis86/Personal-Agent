import { randomUUID } from "node:crypto";
import type { AppConfig } from "../config.js";
import { log } from "../logger.js";
import { createAuditStore, type AuditStore, type UndoBatch } from "./audit.js";
import type { MailServices } from "./index.js";
import type { MailboxId, TrashMoveResult } from "./types.js";

export type DeleteRequestItem = {
  messageId: string;
  sender: string;
  subject: string;
  mailbox?: MailboxId;
};

export function createMailActions(config: AppConfig, mail: MailServices) {
  const audit: AuditStore = createAuditStore(config);

  function writesEnabled(): { ok: true } | { ok: false; error: string } {
    if (!config.ALLOW_WRITE_ACTIONS) {
      return {
        ok: false,
        error:
          "Write actions are disabled. Set ALLOW_WRITE_ACTIONS=true in .env and restart.",
      };
    }
    return { ok: true };
  }

  async function trashOne(
    item: DeleteRequestItem,
  ): Promise<TrashMoveResult & { sender: string; subject: string }> {
    const mailbox = item.mailbox ?? "gmail";
    const provider = mail.get(mailbox);
    if (!provider.writes) {
      return {
        ok: false,
        messageId: item.messageId,
        sender: item.sender,
        subject: item.subject,
        error: "Mailbox does not support trash moves.",
      };
    }

    if (config.WRITE_DRY_RUN) {
      log.info("dry-run trash", {
        messageId: item.messageId,
        sender: item.sender,
      });
      audit.appendAudit({
        id: randomUUID(),
        at: new Date().toISOString(),
        action: "trash",
        messageId: item.messageId,
        sender: item.sender,
        subject: item.subject,
        dryRun: true,
        mailbox,
      });
      return {
        ok: true,
        messageId: item.messageId,
        sender: item.sender,
        subject: item.subject,
        dryRun: true,
      };
    }

    const result = await provider.writes.moveToTrash(item.messageId);
    audit.appendAudit({
      id: randomUUID(),
      at: new Date().toISOString(),
      action: "trash",
      messageId: item.messageId,
      sender: item.sender,
      subject: item.subject,
      simulated: result.simulated,
      mailbox,
    });
    return {
      ...result,
      sender: item.sender,
      subject: item.subject,
    };
  }

  async function deleteMessages(
    items: DeleteRequestItem[],
    opts?: { undoBatchId?: string },
  ) {
    const gate = writesEnabled();
    if (!gate.ok) return { ok: false as const, error: gate.error, results: [] };

    // Idempotent: already-trashed IDs succeed without a second IMAP move.
    const already = audit.getSuppressedTrashIds();
    const results = [];
    for (const item of items) {
      if (already.has(item.messageId)) {
        results.push({
          ok: true as const,
          messageId: item.messageId,
          sender: item.sender,
          subject: item.subject,
          dryRun: config.WRITE_DRY_RUN,
          alreadyTrashed: true,
        });
        continue;
      }
      results.push(await trashOne(item));
    }

    const succeeded = results.filter((r) => r.ok);
    let undoBatchId: string | undefined;
    if (succeeded.length) {
      const existing = audit.getUndoBatch();
      const requestedId =
        typeof opts?.undoBatchId === "string" && opts.undoBatchId.length > 0
          ? opts.undoBatchId
          : undefined;
      // Client chunked deletes pass the same undoBatchId so Undo restores the
      // whole confirm session, not only the last HTTP chunk.
      const merge =
        Boolean(requestedId) &&
        Boolean(existing?.id) &&
        existing!.id === requestedId;
      const batch: UndoBatch = {
        id: requestedId || randomUUID(),
        at: new Date().toISOString(),
        items: [
          ...(merge ? existing!.items : []),
          ...succeeded.map((r) => ({
            messageId: r.messageId,
            sender: r.sender,
            subject: r.subject,
            mailbox: "gmail" as const,
            previousAction: "trash" as const,
          })),
        ],
      };
      // De-dupe by messageId if a chunk retries.
      const seen = new Set<string>();
      batch.items = batch.items.filter((it) => {
        if (seen.has(it.messageId)) return false;
        seen.add(it.messageId);
        return true;
      });
      audit.setUndoBatch(batch);
      undoBatchId = batch.id;
    }

    return {
      ok: true as const,
      dryRun: config.WRITE_DRY_RUN,
      results,
      undoneAvailable: succeeded.length > 0 || Boolean(audit.getUndoBatch()?.items?.length),
      undoBatchId,
    };
  }

  async function keepMessage(item: DeleteRequestItem) {
    audit.appendAudit({
      id: randomUUID(),
      at: new Date().toISOString(),
      action: "keep",
      messageId: item.messageId,
      sender: item.sender,
      subject: item.subject,
      mailbox: item.mailbox ?? "gmail",
    });
    return { ok: true as const };
  }

  async function undoLast() {
    const gate = writesEnabled();
    if (!gate.ok) return { ok: false as const, error: gate.error };

    const batch = audit.getUndoBatch();
    if (!batch?.items?.length) {
      return { ok: false as const, error: "Nothing to undo." };
    }

    const results = [];
    for (const item of batch.items) {
      const provider = mail.get((item.mailbox as MailboxId) || "gmail");
      if (!provider.writes) {
        results.push({
          ok: false,
          messageId: item.messageId,
          error: "no_writes",
        });
        continue;
      }

      if (config.WRITE_DRY_RUN) {
        audit.appendAudit({
          id: randomUUID(),
          at: new Date().toISOString(),
          action: "restore",
          messageId: item.messageId,
          sender: item.sender,
          subject: item.subject,
          dryRun: true,
          mailbox: item.mailbox,
        });
        results.push({
          ok: true,
          messageId: item.messageId,
          dryRun: true,
        });
        continue;
      }

      const result = await provider.writes.restoreFromTrash(item.messageId);
      audit.appendAudit({
        id: randomUUID(),
        at: new Date().toISOString(),
        action: "restore",
        messageId: item.messageId,
        sender: item.sender,
        subject: item.subject,
        simulated: result.simulated,
        mailbox: item.mailbox,
      });
      results.push(result);
    }

    audit.setUndoBatch(null);
    return { ok: true as const, results, dryRun: config.WRITE_DRY_RUN };
  }

  return {
    deleteMessages,
    keepMessage,
    undoLast,
    getUndoBatch: audit.getUndoBatch,
    readRecentAudit: audit.readRecentAudit,
    getSuppressedTrashIds: audit.getSuppressedTrashIds,
  };
}

export type MailActions = ReturnType<typeof createMailActions>;
