import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { AppConfig } from "../config.js";

export type AuditAction = "trash" | "restore" | "keep";

export type AuditEntry = {
  id: string;
  at: string;
  action: AuditAction;
  messageId: string;
  sender: string;
  subject: string;
  dryRun?: boolean;
  simulated?: boolean;
  mailbox: string;
};

export type UndoItem = {
  messageId: string;
  sender: string;
  subject: string;
  mailbox: string;
  previousAction: "trash";
};

export type UndoBatch = {
  id: string;
  at: string;
  items: UndoItem[];
};

export function createAuditStore(config: AppConfig) {
  mkdirSync(config.stateDir, { recursive: true });
  const auditPath = join(config.stateDir, "audit.jsonl");
  const undoPath = join(config.stateDir, "undo-last.json");

  function appendAudit(entry: AuditEntry) {
    appendFileSync(auditPath, `${JSON.stringify(entry)}\n`, "utf8");
  }

  function setUndoBatch(batch: UndoBatch | null) {
    if (!batch) {
      writeFileSync(undoPath, "null\n", "utf8");
      return;
    }
    writeFileSync(undoPath, JSON.stringify(batch, null, 2), "utf8");
  }

  function getUndoBatch(): UndoBatch | null {
    if (!existsSync(undoPath)) return null;
    try {
      const raw = readFileSync(undoPath, "utf8").trim();
      if (!raw || raw === "null") return null;
      const parsed = JSON.parse(raw) as UndoBatch;
      if (!parsed?.items?.length) return null;
      return parsed;
    } catch {
      return null;
    }
  }

  function readRecentAudit(limit = 50): AuditEntry[] {
    if (!existsSync(auditPath)) return [];
    try {
      const lines = readFileSync(auditPath, "utf8")
        .split(/\r?\n/)
        .filter(Boolean);
      return lines
        .slice(-limit)
        .map((line) => JSON.parse(line) as AuditEntry)
        .reverse();
    } catch {
      return [];
    }
  }

  return { appendAudit, setUndoBatch, getUndoBatch, readRecentAudit, auditPath };
}

export type AuditStore = ReturnType<typeof createAuditStore>;
