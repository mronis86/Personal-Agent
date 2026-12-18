import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import { randomUUID } from "node:crypto";
import { readFileSync, existsSync, statSync } from "node:fs";
import { join, extname } from "node:path";
import { fileURLToPath } from "node:url";
import type { AppConfig } from "../config.js";
import { publicConfig } from "../config.js";
import { FIXTURES, FIXTURE_SET_VERSION } from "../mail/fixtures.js";
import type { TriageTools } from "../agent/triage.js";
import type { DigestScheduler } from "../digest/scheduler.js";
import type { MailServices } from "../mail/index.js";
import type { MailActions } from "../mail/actions.js";
import { runOutlookInteractiveLogin } from "../mail/outlook-web.js";
import { extractToken, timingSafeEqualStr } from "./auth.js";
import { log } from "../logger.js";

const root = join(fileURLToPath(new URL(".", import.meta.url)), "../..");
const publicDir = join(root, "public");

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".json": "application/json",
};

function assetVersion(filePath: string): string {
  try {
    // Unsigned 32-bit so cache-bust query stays a positive digit string.
    return String(statSync(filePath).mtimeMs >>> 0);
  } catch {
    return String(Date.now());
  }
}

function withCacheBust(html: string): string {
  const cssV = assetVersion(join(publicDir, "styles.css"));
  const jsV = assetVersion(join(publicDir, "app.js"));
  return html
    .replace(
      /href=(["'])\/styles\.css(?:\?[^"']*)?\1/g,
      `href=$1/styles.css?v=${cssV}$1`,
    )
    .replace(
      /src=(["'])\/app\.js(?:\?[^"']*)?\1/g,
      `src=$1/app.js?v=${jsV}$1`,
    );
}

function staticHeaders(
  filePath: string,
  ext: string,
): Record<string, string> {
  const st = statSync(filePath);
  const etag = `"${st.size.toString(16)}-${Math.trunc(st.mtimeMs).toString(16)}"`;
  const headers: Record<string, string> = {
    "content-type": MIME[ext] || "application/octet-stream",
    etag,
  };
  // HTML always revalidated; JS/CSS revalidate so a normal refresh picks up UI changes.
  if (ext === ".html" || ext === ".js" || ext === ".css") {
    headers["cache-control"] = "no-cache, must-revalidate";
  } else {
    headers["cache-control"] = "public, max-age=3600";
  }
  return headers;
}

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}

function sendJson(res: ServerResponse, status: number, body: unknown) {
  const data = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
  });
  res.end(data);
}

function unauthorized(res: ServerResponse) {
  sendJson(res, 401, { error: "unauthorized" });
}

export function createAppServer(opts: {
  config: AppConfig;
  mail: MailServices;
  triage: TriageTools;
  digest: DigestScheduler;
  actions: MailActions;
}) {
  const { config, mail, triage, digest, actions } = opts;

  type TaskProgress = {
    label: string;
    phase: string;
    current: number;
    total: number;
    percent: number;
    etaSeconds?: number | null;
    cards?: unknown[];
    groupCount?: number;
    senderCount?: number;
    removedIds?: string[];
  };

  type TaskState = {
    startedAt: number;
    updatedAt: number;
    stage: string;
    done: boolean;
    kind?: "delete";
    progress?: TaskProgress;
    cards?: unknown[];
    result?: unknown;
    error?: string;
  };

  type DeleteItem = {
    messageId: string;
    sender: string;
    subject?: string;
    originalCategory?: string;
    originalAction?: string;
  };

  const tasks = new Map<string, TaskState>();
  let lastConnectionTest: Record<string, unknown> | null = null;
  let latestDeleteTaskId: string | null = null;
  let deleteJobRunning = false;

  /** After a successful live IMAP fetch/triage, stop nagging "not tested". */
  function noteLiveFetchSuccess(fetchedCount: number) {
    if (config.MAIL_MODE !== "live") return;
    lastConnectionTest = {
      ok: true,
      inboxCount: fetchedCount,
      source: "fetch",
      testedAt: new Date().toISOString(),
    };
  }

  function getElapsedSeconds(task: TaskState): number {
    return Math.max(0, Math.floor((Date.now() - task.startedAt) / 1000));
  }

  function applyProgress(taskId: string, update: unknown) {
    const t = tasks.get(taskId);
    if (!t || t.done) return;

    if (typeof update === "string") {
      t.stage = update;
      t.updatedAt = Date.now();
      return;
    }

    if (!update || typeof update !== "object") return;
    const u = update as Partial<TaskProgress> & { label?: string };
    const label = typeof u.label === "string" ? u.label : t.stage;
    t.stage = label;
    t.progress = {
      label,
      phase: typeof u.phase === "string" ? u.phase : t.progress?.phase || "fetch",
      current: Number(u.current ?? t.progress?.current ?? 0),
      total: Number(u.total ?? t.progress?.total ?? 0),
      percent: Math.max(0, Math.min(100, Number(u.percent ?? t.progress?.percent ?? 0))),
      etaSeconds: u.etaSeconds === undefined ? t.progress?.etaSeconds ?? null : u.etaSeconds,
      cards: Array.isArray(u.cards) ? u.cards : t.progress?.cards,
      groupCount:
        typeof u.groupCount === "number"
          ? u.groupCount
          : t.progress?.groupCount,
      senderCount:
        typeof u.senderCount === "number"
          ? u.senderCount
          : t.progress?.senderCount,
      removedIds: Array.isArray(u.removedIds)
        ? u.removedIds.filter((id): id is string => typeof id === "string")
        : t.progress?.removedIds,
    };
    if (Array.isArray(u.cards)) t.cards = u.cards;
    t.updatedAt = Date.now();
  }

  function requireAuth(
    req: IncomingMessage,
    res: ServerResponse,
    url: URL,
  ): boolean {
    const token = extractToken(req, url);
    if (!token || !timingSafeEqualStr(token, config.AUTH_TOKEN)) {
      unauthorized(res);
      return false;
    }
    return true;
  }

  function invalidDeleteMessageIds(items: DeleteItem[]): string[] {
    return items
      .filter(
        (it) =>
          !it.messageId ||
          typeof it.messageId !== "string" ||
          it.messageId.includes("|") ||
          it.messageId === "__other_low_volume__",
      )
      .map((it) => it.messageId);
  }

  async function trashDeleteItems(
    items: DeleteItem[],
    undoBatchId?: string,
  ): Promise<
    | { ok: false; error: string }
    | {
        ok: true;
        dryRun: boolean;
        results: Array<{ ok: boolean; messageId: string }>;
        undoneAvailable: boolean;
        undoBatchId?: string;
        cards: unknown[];
        removedIds: string[];
      }
  > {
    const result = await actions.deleteMessages(
      items.map((it) => ({
        messageId: it.messageId,
        sender: it.sender,
        subject: it.subject || "",
      })),
      {
        undoBatchId:
          typeof undoBatchId === "string" ? undoBatchId : undefined,
      },
    );
    if (!result.ok) {
      return { ok: false, error: result.error };
    }

    const okIds = (result.results || [])
      .filter((r) => r.ok)
      .map((r) => r.messageId);

    for (const it of items) {
      if (!okIds.includes(it.messageId)) continue;
      await triage.recordFeedback({
        messageId: it.messageId,
        sender: it.sender,
        originalCategory: (it.originalCategory as any) || "Delete",
        originalAction: (it.originalAction as any) || "delete",
        correctedCategory: "Delete",
        correctedAction: "delete",
        important: false,
        vote: "up",
      });
    }

    const cards =
      okIds.length > 0
        ? triage.removeCardsFromBoard(okIds)
        : triage.getLatestBoard()?.cards ?? [];

    return {
      ok: true,
      dryRun: Boolean(result.dryRun),
      results: result.results || [],
      undoneAvailable: Boolean(result.undoneAvailable),
      undoBatchId: result.undoBatchId,
      cards,
      removedIds: okIds,
    };
  }

  function hasRunningTask(exceptKind?: "delete"): boolean {
    for (const task of tasks.values()) {
      if (task.done) continue;
      if (exceptKind && task.kind === exceptKind) continue;
      return true;
    }
    return false;
  }

  function serializeTask(taskId: string, task: TaskState) {
    return {
      taskId,
      stage: task.stage,
      elapsedSeconds: getElapsedSeconds(task),
      done: task.done,
      kind: task.kind,
      progress: task.progress,
      cards: task.cards,
      result: task.result,
      error: task.error,
    };
  }

  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);
      const path = url.pathname;

      if (req.method === "GET" && path === "/healthz") {
        sendJson(res, 200, { ok: true });
        return;
      }

      if (req.method === "POST" && path === "/api/login") {
        const raw = await readBody(req);
        const body = JSON.parse(raw || "{}") as { token?: string };
        if (!body.token || !timingSafeEqualStr(body.token, config.AUTH_TOKEN)) {
          unauthorized(res);
          return;
        }
        res.writeHead(200, {
          "content-type": "application/json; charset=utf-8",
          "set-cookie": `pa_token=${encodeURIComponent(body.token)}; Path=/; HttpOnly; SameSite=Lax`,
        });
        res.end(JSON.stringify({ ok: true }));
        return;
      }

      if (path.startsWith("/api/")) {
        if (!requireAuth(req, res, url)) return;

        if (req.method === "GET" && path === "/api/status") {
          const board = triage.getLatestBoard();
          const fetchedCount =
            board?.fetchedCount ?? board?.cards?.length ?? 0;
          // Live board with cards implies IMAP already worked this process
          // (or a prior fetch left state) — do not keep showing "not tested".
          if (
            !lastConnectionTest &&
            config.MAIL_MODE === "live" &&
            config.GMAIL_USER &&
            config.GMAIL_APP_PASSWORD &&
            fetchedCount > 0 &&
            board?.mailMode === "live"
          ) {
            noteLiveFetchSuccess(fetchedCount);
          }
          sendJson(res, 200, {
            ...publicConfig(config),
            fixtureCount:
              config.MAIL_MODE === "fixture" ? FIXTURES.length : undefined,
            fixtureSetVersion:
              config.MAIL_MODE === "fixture" ? FIXTURE_SET_VERSION : null,
            fetchedCount,
            lastConnectionTest,
            categoryModel: triage.getCategoryModel(),
            mailboxes: mail.listAvailable().map((m) => ({
              id: m.id,
              label: m.label,
              phase: m.phase,
            })),
          });
          return;
        }

        if (req.method === "POST" && path === "/api/feedback") {
          const raw = await readBody(req);
          const body = JSON.parse(raw || "{}") as {
            messageId?: string;
            sender?: string;
            originalCategory?: string;
            originalAction?: string;
            correctedCategory?: string;
            correctedAction?: string;
            important?: boolean;
            vote?: "up" | "down";
          };

          if (
            !body.messageId ||
            !body.sender ||
            !body.originalCategory ||
            !body.originalAction ||
            !body.correctedCategory ||
            !body.correctedAction ||
            !body.vote
          ) {
            sendJson(res, 400, { error: "missing_fields" });
            return;
          }

          await triage.recordFeedback({
            messageId: body.messageId,
            sender: body.sender,
            originalCategory: body.originalCategory as any,
            originalAction: body.originalAction as any,
            correctedCategory: body.correctedCategory as any,
            correctedAction: body.correctedAction as any,
            important: Boolean(body.important),
            vote: body.vote,
          });

          const categoryChanged =
            body.correctedCategory !== body.originalCategory ||
            body.correctedAction !== body.originalAction;
          let cards = triage.getLatestBoard()?.cards ?? [];
          if (categoryChanged || body.important != null) {
            const why =
              body.correctedAction === "delete"
                ? ["User moved to Suggested delete"]
                : body.correctedAction === "keep"
                  ? ["User kept — trained as not-delete"]
                  : undefined;
            cards = triage.patchBoardCards([
              {
                messageId: body.messageId,
                category: body.correctedCategory as any,
                action: body.correctedAction as any,
                important: Boolean(body.important),
                ...(why
                  ? {
                      whySignals: why,
                      deleteReason:
                        body.correctedAction === "delete" ? why[0] : undefined,
                    }
                  : {}),
              },
            ]);
          }

          sendJson(res, 200, { ok: true, cards });
          return;
        }

        if (req.method === "GET" && path.startsWith("/api/tasks/")) {
          const taskId = path.slice("/api/tasks/".length);
          const task = tasks.get(taskId);
          if (!task) {
            sendJson(res, 404, { error: "task_not_found" });
            return;
          }
          const elapsedSeconds = getElapsedSeconds(task);
          // Basic cleanup: finished tasks older than ~30 minutes are removed.
          if (task.done && Date.now() - task.updatedAt > 30 * 60 * 1000) {
            tasks.delete(taskId);
          }
          sendJson(res, 200, {
            ...serializeTask(taskId, task),
            elapsedSeconds,
          });
          return;
        }

        if (req.method === "GET" && path === "/api/board") {
          const board = triage.getLatestBoard();
          sendJson(res, 200, {
            ...(board || {
              cards: [],
              savedAt: null,
              fetchedCount: 0,
              mailMode: config.MAIL_MODE,
              fixtureSetVersion: null,
            }),
            allowWriteActions: config.ALLOW_WRITE_ACTIONS,
            writeDryRun: config.WRITE_DRY_RUN,
            undoAvailable: Boolean(actions.getUndoBatch()?.items?.length),
            mailFetchLimit: config.MAIL_FETCH_LIMIT,
            mailBatchSize: config.MAIL_BATCH_SIZE,
          });
          return;
        }

        if (req.method === "POST" && path === "/api/mail/keep") {
          const raw = await readBody(req);
          const body = JSON.parse(raw || "{}") as {
            messageId?: string;
            sender?: string;
            subject?: string;
            originalCategory?: string;
            originalAction?: string;
          };
          if (!body.messageId || !body.sender) {
            sendJson(res, 400, { error: "messageId and sender required" });
            return;
          }
          await actions.keepMessage({
            messageId: body.messageId,
            sender: body.sender,
            subject: body.subject || "",
          });
          // Train classifier: Keep means not-delete.
          await triage.recordFeedback({
            messageId: body.messageId,
            sender: body.sender,
            originalCategory: (body.originalCategory as any) || "Delete",
            originalAction: (body.originalAction as any) || "delete",
            correctedCategory: "Other",
            correctedAction: "keep",
            important: false,
            vote: "down",
          });
          const cards = triage.patchBoardCards([
            {
              messageId: body.messageId,
              category: "Other",
              action: "keep",
              whySignals: ["User kept — trained as not-delete"],
            },
          ]);
          sendJson(res, 200, { ok: true, cards });
          return;
        }

        if (req.method === "GET" && path === "/api/mail/delete-job") {
          if (!latestDeleteTaskId) {
            sendJson(res, 200, { job: null });
            return;
          }
          const task = tasks.get(latestDeleteTaskId);
          if (!task) {
            latestDeleteTaskId = null;
            sendJson(res, 200, { job: null });
            return;
          }
          sendJson(res, 200, { job: serializeTask(latestDeleteTaskId, task) });
          return;
        }

        if (req.method === "POST" && path === "/api/mail/delete") {
          const raw = await readBody(req);
          const body = JSON.parse(raw || "{}") as {
            items?: DeleteItem[];
            /** Same id across chunked delete requests → one Undo batch. */
            undoBatchId?: string;
          };
          const items = body.items || [];
          if (!items.length) {
            sendJson(res, 400, { error: "items required" });
            return;
          }

          // Sender Search group keys look like `brand|domain` or `brand|domain|Subtype`.
          // Never accept those as message UIDs — Trash moves need gmail-uid-* / fixture ids.
          const badIds = invalidDeleteMessageIds(items);
          if (badIds.length) {
            sendJson(res, 400, {
              error:
                "items must use message UIDs (not sender group keys). Expand the group and delete selected emails.",
              badIds,
            });
            return;
          }

          const applied = await trashDeleteItems(
            items,
            typeof body.undoBatchId === "string" ? body.undoBatchId : undefined,
          );
          if (!applied.ok) {
            sendJson(res, 403, { error: applied.error });
            return;
          }

          sendJson(res, 200, {
            ok: true,
            dryRun: applied.dryRun,
            results: applied.results,
            undoneAvailable: applied.undoneAvailable,
            undoBatchId: applied.undoBatchId,
            cards: applied.cards,
            removedIds: applied.removedIds,
          });
          return;
        }

        if (req.method === "POST" && path === "/api/mail/delete-async") {
          const raw = await readBody(req);
          const body = JSON.parse(raw || "{}") as {
            items?: DeleteItem[];
            undoBatchId?: string;
          };
          const items = body.items || [];
          if (!items.length) {
            sendJson(res, 400, { error: "items required" });
            return;
          }

          const badIds = invalidDeleteMessageIds(items);
          if (badIds.length) {
            sendJson(res, 400, {
              error:
                "items must use message UIDs (not sender group keys). Expand the group and delete selected emails.",
              badIds,
            });
            return;
          }

          if (!config.ALLOW_WRITE_ACTIONS) {
            sendJson(res, 403, {
              error:
                "Write actions are disabled. Set ALLOW_WRITE_ACTIONS=true in .env and restart.",
            });
            return;
          }

          if (deleteJobRunning) {
            sendJson(res, 409, {
              error: "A delete job is already running.",
              taskId: latestDeleteTaskId,
            });
            return;
          }

          if (hasRunningTask("delete")) {
            sendJson(res, 409, {
              error: "Wait for triage/sort to finish before deleting.",
            });
            return;
          }

          const taskId = randomUUID();
          const startedAt = Date.now();
          const undoBatchId =
            typeof body.undoBatchId === "string" && body.undoBatchId.length > 0
              ? body.undoBatchId
              : randomUUID();
          const total = items.length;
          tasks.set(taskId, {
            startedAt,
            updatedAt: startedAt,
            stage: "Moving to Trash",
            done: false,
            kind: "delete",
            progress: {
              label: "Moving to Trash",
              phase: "delete",
              current: 0,
              total,
              percent: 0,
              etaSeconds: null,
              removedIds: [],
            },
          });
          latestDeleteTaskId = taskId;
          deleteJobRunning = true;

          // Detached from the HTTP request: closing the browser does not stop Trash moves.
          void (async () => {
            const allResults: Array<{ ok: boolean; messageId: string }> = [];
            const removedIds: string[] = [];
            let dryRun = Boolean(config.WRITE_DRY_RUN);
            let undoneAvailable = false;
            let cards: unknown[] = triage.getLatestBoard()?.cards ?? [];
            try {
              for (let i = 0; i < items.length; i++) {
                const applied = await trashDeleteItems(
                  [items[i]!],
                  undoBatchId,
                );
                if (!applied.ok) {
                  const t = tasks.get(taskId);
                  if (!t) return;
                  t.done = true;
                  t.error = applied.error;
                  t.updatedAt = Date.now();
                  return;
                }

                allResults.push(...applied.results);
                for (const id of applied.removedIds) {
                  if (!removedIds.includes(id)) removedIds.push(id);
                }
                if (applied.dryRun) dryRun = true;
                if (applied.undoneAvailable) undoneAvailable = true;
                cards = applied.cards;

                const processed = i + 1;
                const elapsed = Math.max(0.001, (Date.now() - startedAt) / 1000);
                const rate = processed / elapsed;
                applyProgress(taskId, {
                  label: "Moving to Trash",
                  phase: "delete",
                  current: processed,
                  total,
                  percent: Math.round((processed / total) * 100),
                  etaSeconds:
                    processed < total && rate > 0
                      ? Math.round((total - processed) / rate)
                      : null,
                  removedIds: [...removedIds],
                });
              }

              const failCount = allResults.filter((r) => !r.ok).length;
              const t = tasks.get(taskId);
              if (!t) return;
              t.done = true;
              t.stage = "Moving to Trash";
              t.cards = cards;
              t.result = {
                ok: true,
                dryRun,
                results: allResults,
                undoneAvailable,
                undoBatchId,
                cards,
                removedIds,
                okCount: removedIds.length,
                failCount,
                total,
              };
              t.updatedAt = Date.now();
            } catch (err) {
              const t = tasks.get(taskId);
              if (!t) return;
              t.done = true;
              t.error = String(err);
              t.updatedAt = Date.now();
            } finally {
              deleteJobRunning = false;
            }
          })();

          sendJson(res, 200, { taskId });
          return;
        }

        if (req.method === "POST" && path === "/api/mail/undo") {
          const result = await actions.undoLast();
          if (!result.ok) {
            sendJson(res, result.error?.includes("disabled") ? 403 : 400, {
              error: result.error,
            });
            return;
          }
          sendJson(res, 200, result);
          return;
        }

        if (req.method === "POST" && path === "/api/chat") {
          const raw = await readBody(req);
          const body = JSON.parse(raw || "{}") as { message?: string };
          if (!body.message?.trim()) {
            sendJson(res, 400, { error: "message required" });
            return;
          }
          const chatResult = await triage.chat(body.message.trim());
          sendJson(res, 200, chatResult);
          return;
        }

        if (req.method === "POST" && path === "/api/chat-async") {
          const raw = await readBody(req);
          const body = JSON.parse(raw || "{}") as { message?: string };
          if (!body.message?.trim()) {
            sendJson(res, 400, { error: "message required" });
            return;
          }

          const taskId = randomUUID();
          const startedAt = Date.now();
          tasks.set(taskId, {
            startedAt,
            updatedAt: startedAt,
            stage: "Queued…",
            done: false,
          });

          void (async () => {
            try {
              applyProgress(taskId, {
                label: "Thinking…",
                phase: "think",
                current: 0,
                total: 1,
                percent: 5,
              });
              const chatResult = await triage.chat(body.message!.trim(), (s) =>
                applyProgress(taskId, s),
              );
              const t = tasks.get(taskId);
              if (!t) return;
              t.done = true;
              t.result = chatResult;
              if (chatResult.cards) t.cards = chatResult.cards;
              t.updatedAt = Date.now();
            } catch (err) {
              const t = tasks.get(taskId);
              if (!t) return;
              t.done = true;
              t.error = String(err);
              t.updatedAt = Date.now();
            }
          })();

          sendJson(res, 200, { taskId });
          return;
        }

        if (req.method === "POST" && path === "/api/gmail/test") {
          const provider = mail.gmail;
          if (!provider.testConnection) {
            sendJson(res, 400, {
              ok: false,
              error: "Connection test is only available for Gmail.",
            });
            return;
          }
          const result = await provider.testConnection();
          lastConnectionTest = {
            ...result,
            testedAt: new Date().toISOString(),
          };
          // Always 200 so the UI can show errorCode (auth / imap_disabled) clearly.
          sendJson(res, 200, lastConnectionTest);
          return;
        }

        if (req.method === "GET" && path === "/api/mail/stats") {
          const provider = mail.gmail;
          if (!provider.getMailboxStats) {
            sendJson(res, 400, {
              ok: false,
              tabs: [],
              selectedTotal: 0,
              selectedUnread: 0,
              approximate: true,
              error: "Mailbox stats are only available for Gmail.",
            });
            return;
          }
          const tabsParam = url.searchParams.get("tabs") || "";
          const scopeParam = url.searchParams.get("scope") || "";
          const tabs = tabsParam
            .split(",")
            .map((t) => t.trim())
            .filter(Boolean) as Array<
            "Primary" | "Promotions" | "Social" | "Updates" | "Forums"
          >;
          const scopes = new Set([
            "primary",
            "promotions",
            "social",
            "updates",
            "forums",
            "all",
          ]);
          const scope = scopes.has(scopeParam)
            ? (scopeParam as
                | "primary"
                | "promotions"
                | "social"
                | "updates"
                | "forums"
                | "all")
            : undefined;
          const result = await provider.getMailboxStats({
            tabs: tabs.length ? tabs : undefined,
            scope,
          });
          sendJson(res, 200, result);
          return;
        }

        if (req.method === "GET" && path === "/api/categories") {
          sendJson(res, 200, triage.getCategoryModel());
          return;
        }

        if (req.method === "PUT" && path === "/api/categories") {
          const raw = await readBody(req);
          const body = JSON.parse(raw || "{}") as {
            columns?: {
              id: string;
              name: string;
              description?: string;
              order?: number;
              hidden?: boolean;
              builtin?: boolean;
              keywords?: string[];
            }[];
          };
          if (!Array.isArray(body.columns)) {
            sendJson(res, 400, { error: "columns array required" });
            return;
          }
          const model = triage.saveColumns(
            body.columns.map((c, i) => ({
              id: c.id,
              name: c.name || c.id,
              description: c.description || "",
              order: c.order ?? i,
              hidden: Boolean(c.hidden),
              builtin: Boolean(c.builtin),
              keywords: c.keywords || [],
            })),
          );
          sendJson(res, 200, model);
          return;
        }

        if (req.method === "POST" && path === "/api/triage") {
          const raw = await readBody(req);
          const body = JSON.parse(raw || "{}") as {
            mailbox?: "gmail" | "outlook-web";
            /** null/0 = all-time (no day clamp). */
            lookbackDays?: number | null;
            scope?:
              | "primary"
              | "promotions"
              | "social"
              | "updates"
              | "forums"
              | "all";
            tabs?: Array<
              "Primary" | "Promotions" | "Social" | "Updates" | "Forums"
            >;
            limit?: number;
            offset?: number;
            beforeUid?: number;
            accumulate?: boolean;
            excludeMessageIds?: string[];
          };
          if (deleteJobRunning) {
            sendJson(res, 409, {
              error: "A delete job is running. Wait until it finishes.",
            });
            return;
          }
          const result = await triage.triageMailbox(body.mailbox ?? "gmail", undefined, {
            lookbackDays: body.lookbackDays,
            scope: body.scope,
            tabs: body.tabs,
            limit: body.limit,
            offset: body.offset,
            beforeUid: body.beforeUid,
            accumulate: body.accumulate,
            excludeMessageIds: body.excludeMessageIds,
          });
          noteLiveFetchSuccess(
            result.fetchedCount ?? result.cards?.length ?? 0,
          );
          sendJson(res, 200, result);
          return;
        }

        if (req.method === "POST" && path === "/api/triage-async") {
          const raw = await readBody(req);
          const body = JSON.parse(raw || "{}") as {
            mailbox?: "gmail" | "outlook-web";
            /** null/0 = all-time (no day clamp). */
            lookbackDays?: number | null;
            scope?:
              | "primary"
              | "promotions"
              | "social"
              | "updates"
              | "forums"
              | "all";
            tabs?: Array<
              "Primary" | "Promotions" | "Social" | "Updates" | "Forums"
            >;
            limit?: number;
            offset?: number;
            beforeUid?: number;
            accumulate?: boolean;
            excludeMessageIds?: string[];
          };

          if (deleteJobRunning) {
            sendJson(res, 409, {
              error: "A delete job is running. Wait until it finishes.",
            });
            return;
          }

          const taskId = randomUUID();
          const startedAt = Date.now();
          tasks.set(taskId, {
            startedAt,
            updatedAt: startedAt,
            stage: "Queued…",
            done: false,
          });

          void (async () => {
            try {
              applyProgress(taskId, {
                label: "Starting…",
                phase: "fetch",
                current: 0,
                total: 0,
                percent: 0,
              });
              const result = await triage.triageMailbox(
                body.mailbox ?? "gmail",
                (s) => applyProgress(taskId, s),
                {
                  lookbackDays: body.lookbackDays,
                  scope: body.scope,
                  tabs: body.tabs,
                  limit: body.limit,
                  offset: body.offset,
                  beforeUid: body.beforeUid,
                  accumulate: body.accumulate,
                  excludeMessageIds: body.excludeMessageIds,
                },
              );
              noteLiveFetchSuccess(
                result.fetchedCount ?? result.cards?.length ?? 0,
              );
              const t = tasks.get(taskId);
              if (!t) return;
              t.done = true;
              t.result = result;
              t.cards = result.cards;
              t.updatedAt = Date.now();
            } catch (err) {
              const t = tasks.get(taskId);
              if (!t) return;
              t.done = true;
              t.error = String(err);
              t.updatedAt = Date.now();
            }
          })();

          sendJson(res, 200, { taskId });
          return;
        }

        if (req.method === "GET" && path === "/api/digest/latest") {
          sendJson(res, 200, {
            summary: digest.getLatest(),
          });
          return;
        }

        if (req.method === "POST" && path === "/api/digest/run") {
          if (deleteJobRunning) {
            sendJson(res, 409, {
              error: "A delete job is running. Wait until it finishes.",
            });
            return;
          }
          const out = await digest.runNow();
          const board = triage.getLatestBoard();
          const cards = out.cards.length ? out.cards : board?.cards || [];
          noteLiveFetchSuccess(
            out.summary?.fetchedCount ?? cards.length,
          );
          sendJson(res, 200, {
            ok: true,
            digest: out.text,
            summary: out.summary,
            cards,
          });
          return;
        }

        if (req.method === "POST" && path === "/api/digest/run-async") {
          if (deleteJobRunning) {
            sendJson(res, 409, {
              error: "A delete job is running. Wait until it finishes.",
            });
            return;
          }
          const taskId = randomUUID();
          const startedAt = Date.now();
          tasks.set(taskId, {
            startedAt,
            updatedAt: startedAt,
            stage: "Queued…",
            done: false,
          });

          void (async () => {
            try {
              applyProgress(taskId, {
                label: "Starting…",
                phase: "fetch",
                current: 0,
                total: 0,
                percent: 0,
              });
              const out = await digest.runNow((s) => applyProgress(taskId, s));
              const board = triage.getLatestBoard();
              const cards = out.cards.length ? out.cards : board?.cards || [];
              noteLiveFetchSuccess(
                out.summary?.fetchedCount ?? cards.length,
              );
              const t = tasks.get(taskId);
              if (!t) return;
              t.done = true;
              t.result = {
                ok: true,
                digest: out.text,
                summary: out.summary,
                cards,
              };
              t.cards = cards;
              t.updatedAt = Date.now();
            } catch (err) {
              const t = tasks.get(taskId);
              if (!t) return;
              t.done = true;
              t.error = String(err);
              t.updatedAt = Date.now();
            }
          })();

          sendJson(res, 200, { taskId });
          return;
        }

        if (req.method === "POST" && path === "/api/outlook/login") {
          if (!config.OUTLOOK_ENABLED) {
            sendJson(res, 400, {
              error:
                "Outlook disabled. Read docs/outlook-policy.md, then set OUTLOOK_ENABLED=true.",
            });
            return;
          }
          // On-demand headed browser; closes when done. Prefer ENABLE_OUTLOOK_VNC for MFA.
          const result = await runOutlookInteractiveLogin(config);
          sendJson(res, 200, result);
          return;
        }

        sendJson(res, 404, { error: "not found" });
        return;
      }

      // Static files (strip query for cache-busting ?v=…)
      const staticPath = path.split("?")[0] || "/";
      let filePath = join(
        publicDir,
        staticPath === "/" ? "index.html" : staticPath,
      );
      if (!filePath.startsWith(publicDir) || !existsSync(filePath)) {
        res.writeHead(404).end("Not found");
        return;
      }
      const ext = extname(filePath);
      const headers = staticHeaders(filePath, ext);
      if (req.headers["if-none-match"] === headers.etag) {
        res.writeHead(304, headers).end();
        return;
      }
      if (ext === ".html") {
        const html = withCacheBust(readFileSync(filePath, "utf8"));
        res.writeHead(200, {
          ...headers,
          "content-length": Buffer.byteLength(html),
        });
        res.end(html);
        return;
      }
      const body = readFileSync(filePath);
      res.writeHead(200, {
        ...headers,
        "content-length": body.length,
      });
      res.end(body);
    } catch (err) {
      log.error("request failed", { error: String(err) });
      sendJson(res, 500, { error: "internal_error" });
    }
  });

  return server;
}
