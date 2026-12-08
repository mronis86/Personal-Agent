import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import { randomUUID } from "node:crypto";
import { readFileSync, existsSync } from "node:fs";
import { join, extname } from "node:path";
import { fileURLToPath } from "node:url";
import type { AppConfig } from "../config.js";
import { publicConfig } from "../config.js";
import type { TriageTools } from "../agent/triage.js";
import type { DigestScheduler } from "../digest/scheduler.js";
import type { MailServices } from "../mail/index.js";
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
}) {
  const { config, mail, triage, digest } = opts;

  type TaskState = {
    startedAt: number;
    updatedAt: number;
    stage: string;
    done: boolean;
    result?: unknown;
    error?: string;
  };

  const tasks = new Map<string, TaskState>();

  function getElapsedSeconds(task: TaskState): number {
    return Math.max(0, Math.floor((Date.now() - task.startedAt) / 1000));
  }

  function setTaskStage(taskId: string, stage: string) {
    const t = tasks.get(taskId);
    if (!t || t.done) return;
    t.stage = stage;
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
          sendJson(res, 200, {
            ...publicConfig(config),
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

          sendJson(res, 200, { ok: true });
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
            taskId,
            stage: task.stage,
            elapsedSeconds,
            done: task.done,
            result: task.result,
            error: task.error,
          });
          return;
        }

        if (req.method === "POST" && path === "/api/chat") {
          const raw = await readBody(req);
          const body = JSON.parse(raw || "{}") as { message?: string };
          if (!body.message?.trim()) {
            sendJson(res, 400, { error: "message required" });
            return;
          }
          const reply = await triage.chat(body.message.trim());
          sendJson(res, 200, { reply });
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
              setTaskStage(taskId, "Thinking…");
              const reply = await triage.chat(body.message!.trim(), (s) =>
                setTaskStage(taskId, s),
              );
              const t = tasks.get(taskId);
              if (!t) return;
              t.done = true;
              t.result = { reply };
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

        if (req.method === "POST" && path === "/api/triage") {
          const raw = await readBody(req);
          const body = JSON.parse(raw || "{}") as { mailbox?: "gmail" | "outlook-web" };
          const result = await triage.triageMailbox(body.mailbox ?? "gmail");
          sendJson(res, 200, result);
          return;
        }

        if (req.method === "POST" && path === "/api/triage-async") {
          const raw = await readBody(req);
          const body = JSON.parse(raw || "{}") as { mailbox?: "gmail" | "outlook-web" };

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
              setTaskStage(taskId, "Starting…");
              const result = await triage.triageMailbox(body.mailbox ?? "gmail", (s) =>
                setTaskStage(taskId, s),
              );
              const t = tasks.get(taskId);
              if (!t) return;
              t.done = true;
              t.result = result;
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

        if (req.method === "POST" && path === "/api/digest/run") {
          const text = await digest.runNow();
          sendJson(res, 200, { ok: true, digest: text });
          return;
        }

        if (req.method === "POST" && path === "/api/digest/run-async") {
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
              setTaskStage(taskId, "Starting…");
              const text = await digest.runNow((s) => setTaskStage(taskId, s));
              const t = tasks.get(taskId);
              if (!t) return;
              t.done = true;
              t.result = { ok: true, digest: text };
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

      // Static files
      let filePath = join(publicDir, path === "/" ? "index.html" : path);
      if (!filePath.startsWith(publicDir) || !existsSync(filePath)) {
        res.writeHead(404).end("Not found");
        return;
      }
      const ext = extname(filePath);
      res.writeHead(200, { "content-type": MIME[ext] || "application/octet-stream" });
      res.end(readFileSync(filePath));
    } catch (err) {
      log.error("request failed", { error: String(err) });
      sendJson(res, 500, { error: "internal_error" });
    }
  });

  return server;
}
