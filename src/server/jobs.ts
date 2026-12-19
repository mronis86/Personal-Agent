import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { log } from "../logger.js";

export type JobKind = "triage" | "load-more" | "delete" | "digest" | "chat";

export type TaskProgress = {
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

export type DeleteItem = {
  messageId: string;
  sender: string;
  subject?: string;
  originalCategory?: string;
  originalAction?: string;
};

export type DeleteJobPayload = {
  items: DeleteItem[];
  undoBatchId: string;
  nextIndex: number;
  results: Array<{ ok: boolean; messageId: string }>;
  removedIds: string[];
  dryRun: boolean;
  undoneAvailable: boolean;
};

export type TaskState = {
  startedAt: number;
  updatedAt: number;
  stage: string;
  done: boolean;
  kind?: JobKind;
  progress?: TaskProgress;
  cards?: unknown[];
  result?: unknown;
  error?: string;
  interrupted?: boolean;
  deletePayload?: DeleteJobPayload;
};

export type SerializedJob = {
  taskId: string;
  stage: string;
  elapsedSeconds: number;
  done: boolean;
  kind?: JobKind;
  progress?: TaskProgress;
  cards?: unknown[];
  result?: unknown;
  error?: string;
  interrupted?: boolean;
};

type PersistedFile = {
  currentId: string | null;
  latestDeleteId: string | null;
  tasks: Record<string, TaskState>;
};

const FINISHED_TTL_MS = 30 * 60 * 1000;
const INTERRUPTED_ERROR =
  "This job was interrupted because the server restarted. Start it again.";

export function createJobStore(stateDir: string) {
  const persistPath = join(stateDir, "current-job.json");
  const tasks = new Map<string, TaskState>();
  let currentId: string | null = null;
  let latestDeleteId: string | null = null;

  function persist() {
    const payload: PersistedFile = {
      currentId,
      latestDeleteId,
      tasks: Object.fromEntries(tasks.entries()),
    };
    try {
      writeFileSync(persistPath, JSON.stringify(payload), "utf8");
    } catch (err) {
      log.warn("failed to persist job state", { error: String(err) });
    }
  }

  function restoreFromDisk() {
    if (!existsSync(persistPath)) return;
    try {
      const raw = readFileSync(persistPath, "utf8");
      const parsed = JSON.parse(raw) as PersistedFile;
      if (!parsed || typeof parsed !== "object") return;
      currentId = parsed.currentId ?? null;
      latestDeleteId = parsed.latestDeleteId ?? null;
      for (const [id, task] of Object.entries(parsed.tasks || {})) {
        if (!task || typeof task !== "object") continue;
        tasks.set(id, task);
      }
    } catch (err) {
      log.warn("failed to restore job state", { error: String(err) });
    }
  }

  restoreFromDisk();

  function elapsedSeconds(task: TaskState): number {
    return Math.max(0, Math.floor((Date.now() - task.startedAt) / 1000));
  }

  function serialize(taskId: string, task: TaskState): SerializedJob {
    return {
      taskId,
      stage: task.stage,
      elapsedSeconds: elapsedSeconds(task),
      done: task.done,
      kind: task.kind,
      progress: task.progress,
      cards: task.cards,
      result: task.result,
      error: task.error,
      interrupted: task.interrupted,
    };
  }

  function get(taskId: string): TaskState | undefined {
    return tasks.get(taskId);
  }

  function getCurrent(): { taskId: string; task: TaskState } | null {
    if (!currentId) return null;
    const task = tasks.get(currentId);
    if (!task) return null;
    return { taskId: currentId, task };
  }

  function getLatestDelete(): { taskId: string; task: TaskState } | null {
    if (!latestDeleteId) return null;
    const task = tasks.get(latestDeleteId);
    if (!task) return null;
    return { taskId: latestDeleteId, task };
  }

  function hasRunning(exceptKind?: JobKind): boolean {
    for (const task of tasks.values()) {
      if (task.done) continue;
      if (exceptKind && task.kind === exceptKind) continue;
      return true;
    }
    return false;
  }

  function isDeleteRunning(): boolean {
    for (const task of tasks.values()) {
      if (!task.done && task.kind === "delete") return true;
    }
    return false;
  }

  function create(
    taskId: string,
    init: Omit<TaskState, "updatedAt"> & { updatedAt?: number },
  ): TaskState {
    const startedAt = init.startedAt;
    const task: TaskState = {
      ...init,
      startedAt,
      updatedAt: init.updatedAt ?? startedAt,
    };
    tasks.set(taskId, task);
    currentId = taskId;
    if (task.kind === "delete") latestDeleteId = taskId;
    persist();
    return task;
  }

  function applyProgress(taskId: string, update: unknown) {
    const t = tasks.get(taskId);
    if (!t || t.done) return;

    if (typeof update === "string") {
      t.stage = update;
      t.updatedAt = Date.now();
      persist();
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
      percent: Math.max(
        0,
        Math.min(100, Number(u.percent ?? t.progress?.percent ?? 0)),
      ),
      etaSeconds:
        u.etaSeconds === undefined
          ? t.progress?.etaSeconds ?? null
          : u.etaSeconds,
      cards: Array.isArray(u.cards) ? u.cards : t.progress?.cards,
      groupCount:
        typeof u.groupCount === "number" ? u.groupCount : t.progress?.groupCount,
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
    persist();
  }

  function finish(
    taskId: string,
    patch: {
      result?: unknown;
      cards?: unknown[];
      stage?: string;
      error?: string;
      interrupted?: boolean;
    },
  ) {
    const t = tasks.get(taskId);
    if (!t) return;
    t.done = true;
    if (patch.stage) t.stage = patch.stage;
    if (patch.result !== undefined) t.result = patch.result;
    if (patch.cards !== undefined) t.cards = patch.cards;
    if (patch.error !== undefined) t.error = patch.error;
    if (patch.interrupted) t.interrupted = true;
    t.updatedAt = Date.now();
    persist();
  }

  function markInterruptedUnfinished() {
    const resumable: Array<{ taskId: string; task: TaskState }> = [];
    for (const [taskId, task] of tasks.entries()) {
      if (task.done) continue;
      if (task.kind === "delete" && task.deletePayload?.items?.length) {
        resumable.push({ taskId, task });
        continue;
      }
      task.done = true;
      task.interrupted = true;
      task.error = INTERRUPTED_ERROR;
      task.updatedAt = Date.now();
    }
    persist();
    return resumable;
  }

  function dropExpiredFinished(taskId: string) {
    const task = tasks.get(taskId);
    if (!task?.done) return;
    if (Date.now() - task.updatedAt <= FINISHED_TTL_MS) return;
    tasks.delete(taskId);
    if (currentId === taskId) currentId = null;
    if (latestDeleteId === taskId) latestDeleteId = null;
    persist();
  }

  function updateDeletePayload(
    taskId: string,
    patch: Partial<DeleteJobPayload>,
  ) {
    const t = tasks.get(taskId);
    if (!t?.deletePayload) return;
    t.deletePayload = { ...t.deletePayload, ...patch };
    t.updatedAt = Date.now();
    persist();
  }

  return {
    persistPath,
    get,
    getCurrent,
    getLatestDelete,
    hasRunning,
    isDeleteRunning,
    create,
    applyProgress,
    finish,
    serialize,
    elapsedSeconds,
    markInterruptedUnfinished,
    dropExpiredFinished,
    updateDeletePayload,
    persist,
    INTERRUPTED_ERROR,
  };
}

export type JobStore = ReturnType<typeof createJobStore>;
