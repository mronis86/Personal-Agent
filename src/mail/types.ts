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
};

/** Future write surface — not exposed in v1. */
export type MailboxWriteOps = {
  sendMessage: (input: {
    to: string[];
    subject: string;
    bodyText: string;
  }) => Promise<{ messageId: string }>;
  archiveMessage: (messageId: string) => Promise<{ ok: true }>;
  deleteMessage: (messageId: string) => Promise<{ ok: true }>;
  labelMessage: (
    messageId: string,
    labels: string[],
  ) => Promise<{ ok: true }>;
};
