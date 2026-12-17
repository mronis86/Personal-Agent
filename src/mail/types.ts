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
  /** First http(s) URL from List-Unsubscribe when present (link-first unsubscribe). */
  listUnsubscribeUrl?: string | null;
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
  /** Short human signals shown as the card "Why" line */
  whySignals?: string[];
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
  /**
   * Skip this many newest messages before taking `limit` (multi-batch
   * "Load more" for large unread piles). Newest-first paging.
   * Prefer `beforeUid` for live IMAP — count offset alone fails when SEARCH
   * truncates the UID set.
   */
  offset?: number;
  /**
   * Exclusive UID cursor for live IMAP "Load more": return the newest `limit`
   * matches with UID strictly less than this value (older than the prior page).
   * When set (or offset > 0), live IMAP does not re-apply lookbackDays — Days
   * only windows the opening page; append pages walk older mail by UID.
   * Ignored when `excludeUids` is non-empty — exclude mode fills newest-not-on-board
   * first (new arrivals), then older continuum.
   */
  beforeUid?: number;
  /**
   * UIDs already on the triage board. Live IMAP skips these and fills the
   * batch with newest matching mail not yet on the board, then older.
   */
  excludeUids?: number[];
  query?: string;
  /**
   * Override config lookback (days). Applied on the first batch only; ignored
   * for append pages (beforeUid / offset > 0 / excludeUids).
   * `null` or `≤0` = no day clamp (all-time / whole inbox for that query).
   */
  lookbackDays?: number | null;
  /** Which Gmail tab(s) to fetch. Default: primary. */
  scope?: MailScope;
  /**
   * Explicit Gmail category tabs (X-GM-RAW per tab). When non-empty, overrides
   * the scope→tab mapping — used by Sender Search multi-select.
   */
  tabs?: GmailTab[];
  /** When scope=all or multiple tabs, max messages per tab (defaults to limit or config). */
  perTabLimit?: number;
};

/** Result of listMessages — messages plus paging signals for Load more. */
export type ListMessagesResult = {
  messages: MessageSummary[];
  /** True when this page filled the requested per-tab/limit size. */
  pageFull?: boolean;
  /** True when Days lookback was applied to this fetch (opening window). */
  usedLookback?: boolean;
};

export type GmailConnectionTestResult = {
  ok: boolean;
  inboxCount?: number;
  /** Whole-INBOX unseen via IMAP STATUS when available. */
  inboxUnread?: number;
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

/** Per-tab mailbox counts (Gmail category via X-GM-RAW SEARCH). */
export type MailboxTabStat = {
  tab: GmailTab;
  total: number;
  unread: number;
  /** True when SEARCH may truncate or counts are otherwise not exact. */
  approximate: boolean;
};

/**
 * Inbox / selected-tab totals for the cleanup assistant header.
 * Prefer unread for cleanup progress; totals help Gmail-like visibility.
 */
export type MailboxStatsResult = {
  ok: boolean;
  /** Whole INBOX message count (IMAP STATUS MESSAGES) when available. */
  inboxTotal?: number;
  /** Whole INBOX unread (IMAP STATUS UNSEEN) when available. */
  inboxUnread?: number;
  tabs: MailboxTabStat[];
  /** Sum of selected tab totals. */
  selectedTotal: number;
  /** Sum of selected tab unreads — preferred cleanup denominator. */
  selectedUnread: number;
  /** True when any tab count (or the aggregate) should be treated as ≈. */
  approximate: boolean;
  note?: string;
  error?: string;
  source?: "imap" | "fixture";
};

export type MailboxStatsInput = {
  tabs?: GmailTab[];
  scope?: MailScope;
};

export type MailboxProvider = {
  id: MailboxId;
  label: string;
  phase: "v1" | "experimental";
  listMessages: (input: ListInboxInput) => Promise<ListMessagesResult>;
  getMessage: (messageId: string) => Promise<MessageDetail | null>;
  writes?: MailboxWriteOps;
  testConnection?: () => Promise<GmailConnectionTestResult>;
  /** Approximate total/unread for selected Gmail tabs (cleanup assistant). */
  getMailboxStats?: (
    input?: MailboxStatsInput,
  ) => Promise<MailboxStatsResult>;
};

/** Built-in AI/kanban category ids inside a Gmail tab bucket. */
export type BuiltinBoardCategory =
  | "Personal"
  | "Receipts"
  | "Updates"
  | "Other"
  | "Delete";

/** One kanban column — builtins + user-defined. Stored in custom-categories.json. */
export type BoardColumn = {
  id: string;
  name: string;
  description: string;
  order: number;
  hidden?: boolean;
  builtin?: boolean;
  /** Optional keyword hints for heuristics / few-shot prompts */
  keywords?: string[];
  createdAt?: string;
};

/** @deprecated prefer BoardColumn; kept for older call sites */
export type CustomCategory = BoardColumn;

export type CategoryModel = {
  columns: BoardColumn[];
  /** Visible columns in display order */
  visible: BoardColumn[];
  builtinIds: BuiltinBoardCategory[];
};
