export type MailboxId = "gmail" | "outlook-web";

export type MessageSummary = {
  id: string;
  mailbox: MailboxId;
  from: string;
  subject: string;
  receivedAt: string;
  snippet: string;
  labels: string[];
  unread: boolean;
};

export type MessageDetail = MessageSummary & {
  to: string[];
  bodyText: string;
};

export type CleanupSuggestion = {
  messageId: string;
  action: "archive" | "label" | "unsubscribe" | "delete" | "keep";
  reason: string;
  proposedLabel?: string;
  /** 0–1 confidence when action is delete */
  confidence?: number;
};

export type TrashMoveResult = {
  ok: boolean;
  messageId: string;
  dryRun?: boolean;
  simulated?: boolean;
  error?: string;
};

export type MailboxWriteOps = {
  /** Move message to Trash (recoverable). Never expunges. */
  moveToTrash: (messageId: string) => Promise<TrashMoveResult>;
  /** Move message from Trash back to INBOX. */
  restoreFromTrash: (messageId: string) => Promise<TrashMoveResult>;
};

export type ListInboxInput = {
  mailbox?: MailboxId;
  limit?: number;
  query?: string;
};

export type MailboxProvider = {
  id: MailboxId;
  label: string;
  phase: "v1" | "experimental";
  listMessages: (input: ListInboxInput) => Promise<MessageSummary[]>;
  getMessage: (messageId: string) => Promise<MessageDetail | null>;
  writes?: MailboxWriteOps;
};
