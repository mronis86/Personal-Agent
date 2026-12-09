export type MailboxId = "gmail" | "outlook-web";

/** Gmail inbox tabs / categories when exposed via X-GM-LABELS. */
export type GmailTab =
  | "Primary"
  | "Social"
  | "Promotions"
  | "Updates"
  | "Forums";

/**
 * Which Gmail tab(s) to scan.
 * `all` = limited fetch per tab (Scan all tabs).
 */
export type MailScope =
  | "primary"
  | "promotions"
  | "social"
  | "updates"
  | "forums"
  | "all";

export const GMAIL_TABS: GmailTab[] = [
  "Primary",
  "Promotions",
  "Social",
  "Updates",
  "Forums",
];

export const MAIL_SCOPES: MailScope[] = [
  "primary",
  "promotions",
  "social",
  "updates",
  "all",
];

export type MessageSummary = {
  id: string;
  mailbox: MailboxId;
  from: string;
  subject: string;
  receivedAt: string;
  snippet: string;
  labels: string[];
  unread: boolean;
  /** Gmail category tab when known */
  gmailTab?: GmailTab | null;
  /** True when List-Unsubscribe header is present */
  hasListUnsubscribe?: boolean;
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
  trashPath?: string;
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
  /** Override config lookback (days). */
  lookbackDays?: number;
  /** Which Gmail tab(s) to fetch. Default: primary. */
  scope?: MailScope;
  /** When scope=all, max messages per tab (defaults to limit or config). */
  perTabLimit?: number;
};

export type GmailConnectionTestResult = {
  ok: boolean;
  inboxCount?: number;
  trashPath?: string;
  host?: string;
  user?: string;
  testedAt?: string;
  error?: string;
  errorCode?:
    | "not_configured"
    | "auth"
    | "imap_disabled"
    | "network"
    | "unknown";
};

export type MailboxProvider = {
  id: MailboxId;
  label: string;
  phase: "v1" | "experimental";
  listMessages: (input: ListInboxInput) => Promise<MessageSummary[]>;
  getMessage: (messageId: string) => Promise<MessageDetail | null>;
  writes?: MailboxWriteOps;
  testConnection?: () => Promise<GmailConnectionTestResult>;
};

/** Built-in AI/kanban categories inside a Gmail tab bucket. */
export type BuiltinBoardCategory =
  | "Personal"
  | "Receipts"
  | "Updates"
  | "Other"
  | "Delete";

export type CustomCategory = {
  id: string;
  name: string;
  description?: string;
  /** Optional keyword hints for heuristics / few-shot prompts */
  keywords?: string[];
  createdAt: string;
};

export type CategoryModel = {
  builtin: BuiltinBoardCategory[];
  custom: CustomCategory[];
};
