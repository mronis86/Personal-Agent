const loginSection = document.getElementById("login");
const appSection = document.getElementById("app");
const loginForm = document.getElementById("login-form");
const loginError = document.getElementById("login-error");
const statusEl = document.getElementById("status");
const logEl = document.getElementById("log");
const chatForm = document.getElementById("chat-form");
const messageInput = document.getElementById("message");

const sendBtn = chatForm.querySelector('button[type="submit"]');
const triageBtn = document.getElementById("btn-triage");
const digestBtn = document.getElementById("btn-digest");
const testGmailBtn = document.getElementById("btn-test-gmail");
const undoBtn = document.getElementById("btn-undo");
const deleteAllBtn = document.getElementById("btn-delete-all");
const mailLookbackEl = document.getElementById("mail-lookback");
const mailFetchLimitEl = document.getElementById("mail-fetch-limit");
const mailScopeSeg = document.getElementById("mail-scope-seg");
const connStatusEl = document.getElementById("conn-status");
const mailboxStatsEl = document.getElementById("mailbox-stats");
const gmailTabBar = document.getElementById("gmail-tab-bar");
const deleteConfirm = document.getElementById("delete-confirm");
const deleteConfirmSummary = document.getElementById("delete-confirm-summary");
const deleteConfirmList = document.getElementById("delete-confirm-list");
const inboxBatchBar = document.getElementById("inbox-batch-bar");

const workIndicator = document.getElementById("work-indicator");
const workMain = document.getElementById("work-main");
const workDots = document.getElementById("work-dots");
const workTime = document.getElementById("work-time");
const workStage = document.getElementById("work-stage");
const workEta = document.getElementById("work-eta");
const workPct = document.getElementById("work-pct");
const workBarFill = document.getElementById("work-bar-fill");
const workCount = document.getElementById("work-count");
const chatDrawer = document.getElementById("chat-drawer");
const chatToggleBtn = document.getElementById("btn-chat-toggle");
const chatCloseBtn = document.getElementById("btn-chat-close");
const DELETE_JOB_STORAGE_KEY = "paDeleteTaskId";
const JOB_ACK_KEY = "paJobAck";
const DELETE_JOB_ACK_KEY = "paDeleteAck";

let lastStatus = null;
let busyButtons = new Set();
let allowWriteActions = false;
let writeDryRun = false;
let pendingDeleteItems = [];
let allCards = [];
let activeBoardTab = localStorage.getItem("boardTab") || "Primary";
/** Sender Search multi-select (Primary / Social / Promotions; Updates optional). */
let selectedBoardTabs = [activeBoardTab];
let selectedScope = localStorage.getItem("mailScope") || "primary";
let boardView = localStorage.getItem("boardView") || "columns";
let expandedGroupKeys = new Set();
/** Per-email selection in Sender Search (messageId). */
let selectedMessageIds = new Set();
/** Expanded email preview rows in Sender Search (messageId). */
let expandedMessageIds = new Set();
/**
 * Message UIDs successfully trashed this session. Filters progress/re-triage
 * paints so mid-sort deletes do not resurrect until undo/restore.
 */
let removedMessageIds = new Set();
/** Newest-first offset for multi-batch Sender Search / triage. */
let fetchOffset = 0;
/** Live IMAP UID cursor for Load more (preferred over count offset). */
let fetchBeforeUid = null;
let triageHasMore = false;
let lastConn = null;
/** Latest /api/mail/stats payload for selected tabs. */
let lastMailboxStats = null;
/** Remember Days when switching to Sender Search (all-time default). */
let savedColumnsLookback =
  localStorage.getItem("mailLookbackColumns") ||
  mailLookbackEl?.value ||
  "14";
let actionInFlight = false;
/** Task id the page is currently watching. The server owns the job itself. */
let watchingJobId = null;
let jobWatchActive = false;
let activeJobKind = null;
let activeJobController = null;
const MAILBOX_STATS_STORAGE_KEY = "paMailboxStats";

/** True while triage/digest/chat is working or a board write is in flight. */
function isBoardBusy() {
  return actionInFlight || busyButtons.size > 0;
}

/** Message UIDs only — reject sender/subtype group keys (`brand|domain`). */
function isMailMessageId(id) {
  return (
    typeof id === "string" &&
    id.length > 0 &&
    !id.includes("|") &&
    id !== "__other_low_volume__"
  );
}

function filterRemovedCards(cards) {
  const list = Array.isArray(cards) ? cards : [];
  if (!removedMessageIds.size) return list;
  return list.filter((c) => c && !removedMessageIds.has(c.messageId));
}
const toastHost = document.getElementById("toast-host");
const boardTwo = document.getElementById("board-two");
const boardSender = document.getElementById("board-sender");
const senderGroupList = document.getElementById("sender-group-list");
const senderGroupSummary = document.getElementById("sender-group-summary");
const viewColumnsBtn = document.getElementById("view-columns");
const viewSenderBtn = document.getElementById("view-sender");
const boardViewTabHint = document.getElementById("board-view-tab-hint");
const btnLoadNextBatch = document.getElementById("btn-load-next-batch");
const btnLoadNextBatchFoot = document.getElementById("btn-load-next-batch-foot");
const senderBatchStatus = document.getElementById("sender-batch-status");
const senderBatchStatusFoot = document.getElementById("sender-batch-status-foot");
const senderBatchBarFoot = document.getElementById("sender-batch-bar-foot");
const loadMoreButtons = [btnLoadNextBatch, btnLoadNextBatchFoot].filter(Boolean);

// Idle: never show the working indicator.
workIndicator.hidden = true;
chatDrawer.hidden = true;

function append(role, text) {
  logEl.textContent += `\n[${role}]\n${text}\n`;
  logEl.scrollTop = logEl.scrollHeight;
}

function showToast(message, kind = "ok") {
  if (!toastHost || !message) return;
  const el = document.createElement("div");
  el.className = `toast toast-${kind}`;
  el.setAttribute("role", "status");
  el.textContent = message;
  toastHost.appendChild(el);
  window.setTimeout(() => {
    el.remove();
  }, kind === "err" ? 5500 : 3200);
}

function applyServerCards(cards) {
  if (!Array.isArray(cards)) return false;
  renderBoard(cards);
  return true;
}

async function api(path, options = {}) {
  const res = await fetch(path, {
    ...options,
    headers: {
      "content-type": "application/json",
      ...(options.headers || {}),
    },
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || res.statusText);
  return data;
}

async function getJson(path) {
  const res = await fetch(path);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || res.statusText);
  return data;
}

function setChatOpen(open) {
  chatDrawer.hidden = !open;
  chatToggleBtn.setAttribute("aria-expanded", open ? "true" : "false");
}

function formatEta(seconds) {
  if (seconds == null || Number.isNaN(seconds)) return "";
  const s = Math.max(0, Math.round(seconds));
  if (s <= 0) return "ETA ~0s";
  if (s < 60) return `ETA ~${s}s`;
  const m = Math.floor(s / 60);
  const rem = s % 60;
  return rem ? `ETA ~${m}m ${rem}s` : `ETA ~${m}m`;
}

function startWorkingIndicator(targetButton, initialStage, opts = {}) {
  const startedAt =
    Date.now() - Math.max(0, Number(opts.elapsedSeconds) || 0) * 1000;
  let dots = 0;
  const mode = opts.mode === "delete" ? "delete" : "work";
  const mainLabel = opts.mainLabel || (mode === "delete" ? "Deleting" : "Working");

  busyButtons.add(targetButton);
  targetButton.disabled = true;
  triageBtn.disabled = true;
  digestBtn.disabled = true;
  sendBtn.disabled = true;
  // Lock Sender Search bulk actions while headers are still sorting/loading.
  updateDeleteAllButton();
  document.body.classList.add("board-busy");
  if (mode === "delete") workIndicator.classList.add("is-delete");
  else workIndicator.classList.remove("is-delete");
  // Re-render so Keep/Delete and Sender Search actions show disabled state.
  renderBoard(allCards);
  syncLoadNextButton();

  workIndicator.hidden = false;
  workIndicator.removeAttribute("hidden");
  if (workMain) workMain.textContent = mainLabel;
  workStage.textContent = initialStage || "";
  workTime.textContent = "0s";
  workDots.textContent = ".";
  workEta.textContent = "";
  workPct.textContent = "";
  workCount.textContent = "";
  workBarFill.style.width = "0%";

  function renderElapsed() {
    const seconds = Math.floor((Date.now() - startedAt) / 1000);
    workTime.textContent = `${seconds}s`;
  }

  renderElapsed();

  const timerInt = setInterval(renderElapsed, 1000);
  const dotsInt = setInterval(() => {
    dots = (dots + 1) % 4;
    workDots.textContent = ".".repeat(Math.max(1, dots));
  }, 280);

  return {
    setProgress(payload) {
      if (!payload) return;
      if (typeof payload === "string") {
        workStage.textContent = payload;
        return;
      }
      const p = payload.progress || payload;
      if (payload.stage) workStage.textContent = payload.stage;
      if (typeof p.label === "string") workStage.textContent = p.label;

      const percent = Math.max(0, Math.min(100, Number(p.percent ?? 0)));
      workBarFill.style.width = `${percent}%`;
      workPct.textContent = `${percent}%`;

      let current = Number(p.current ?? 0);
      const total = Number(p.total ?? 0);
      const groupCount = Number(p.groupCount ?? 0);
      const senderCount = Number(p.senderCount ?? 0);
      // Summarize happens after every fetched email is classified. Never show
      // 0/N just because the model batch index starts at 0.
      if (p.phase === "summarize" && total > 0 && current <= 0) {
        current = total;
      }
      if (p.phase === "delete" && total > 0) {
        workCount.textContent = `Deleting ${current} of ${total}`;
      } else if (total > 0) {
        const groupBit =
          groupCount > 0
            ? ` · ${groupCount} group${groupCount === 1 ? "" : "s"}${
                senderCount ? ` / ${senderCount} sender${senderCount === 1 ? "" : "s"}` : ""
              }`
            : "";
        workCount.textContent = `${current}/${total} emails${groupBit}`;
      } else if (p.phase === "fetch") {
        workCount.textContent = "Fetching…";
      } else if (p.phase === "delete") {
        workCount.textContent = "Deleting…";
      } else {
        workCount.textContent = "";
      }

      if (p.etaSeconds == null) workEta.textContent = "";
      else workEta.textContent = formatEta(p.etaSeconds);
      syncLoadNextButton();

      const incoming = Array.isArray(payload.cards)
        ? payload.cards
        : Array.isArray(p.cards)
          ? p.cards
          : null;
      if (incoming) {
        // Mid-Load-more stages often emit [] or the new batch only. Never wipe a
        // non-empty board with an empty progress payload; merge batch cards so
        // "on board" / Loaded stay cumulative instead of resetting to batch size.
        if (allCards.length > 0 && incoming.length === 0) {
          // keep current board
        } else if (allCards.length > 0 && incoming.length > 0) {
          const byId = new Map(allCards.map((c) => [c.messageId, c]));
          for (const c of incoming) {
            if (c && c.messageId) byId.set(c.messageId, c);
          }
          renderBoard([...byId.values()]);
        } else {
          renderBoard(incoming);
        }
        syncLoadNextButton();
      }
    },
    stop() {
      clearInterval(timerInt);
      clearInterval(dotsInt);
      workIndicator.hidden = true;
      workIndicator.setAttribute("hidden", "");
      workIndicator.classList.remove("is-delete");
      if (workMain) workMain.textContent = "Working";
      busyButtons.delete(targetButton);
      if (busyButtons.size === 0) {
        triageBtn.disabled = false;
        digestBtn.disabled = false;
        sendBtn.disabled = false;
        document.body.classList.remove("board-busy");
      }
      // Re-enable Sender Search delete/keep once classify/sort finishes.
      updateDeleteAllButton();
      syncSenderSelectionBar(
        cardsForVisibleTabs(allCards),
      );
      renderBoard(allCards);
      syncLoadNextButton();
    },
  };
}

function sleepMs(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function isMissingTaskError(err) {
  return /task_not_found|unauthorized/i.test(String(err?.message || err));
}

/** Keep watching until the server job finishes. Hidden-tab timer delay is not a cancel. */
async function waitForTask(taskId, controller, onDone) {
  const pollMs = 350;

  while (true) {
    let t = null;
    try {
      t = await getJson(`/api/tasks/${encodeURIComponent(taskId)}`);
    } catch (err) {
      if (isMissingTaskError(err)) throw err;
      // Brief disconnect or a throttled hidden tab: keep watching. Do not cancel.
      await sleepMs(pollMs);
      continue;
    }
    controller.setProgress(t);

    if (t.done) {
      if (t.error) throw new Error(String(t.error));
      onDone(t.result);
      return t;
    }

    await sleepMs(pollMs);
  }
}

function applyBoardFromResult(result) {
  if (!result) return;
  if (Array.isArray(result.cards)) {
    const cardN = result.cards.length;
    const fetchedHint =
      result.fetchedCount ??
      result.messages?.length ??
      result.summary?.fetchedCount ??
      cardN;
    // Cumulative loaded count — never shrink to a single-batch size after Load more.
    if (typeof result.nextOffset === "number") {
      fetchOffset = Math.max(result.nextOffset, Number(fetchedHint) || 0, cardN);
    } else {
      fetchOffset = Math.max(Number(fetchedHint) || 0, cardN);
    }
    if (typeof result.nextBeforeUid === "number" && result.nextBeforeUid > 1) {
      fetchBeforeUid = result.nextBeforeUid;
    } else if (!result.hasMore) {
      fetchBeforeUid = null;
    }
    triageHasMore = Boolean(result.hasMore);
    renderBoard(result.cards);
    syncLoadNextButton();
    const fetched = fetchedHint;
    if (lastStatus) {
      lastStatus.fetchedCount = fetched;
      statusEl.textContent = formatStatusLine(lastStatus, fetched);
    }
    // Successful live fetch ⇒ treat Gmail as working (no more "not tested").
    if (
      lastStatus &&
      lastStatus.mailMode === "live" &&
      fetched > 0 &&
      (!lastConn || lastConn.ok !== false)
    ) {
      setConnStatus({
        ok: true,
        inboxCount: fetched,
        source: "fetch",
        testedAt: new Date().toISOString(),
      });
    }
  }
}

function kindFromStartPath(startPath, startBody) {
  if (startPath === "/api/digest/run-async") return "digest";
  if (startPath === "/api/chat-async") return "chat";
  if (startBody?.accumulate) return "load-more";
  return "triage";
}

async function ackFinishedCurrentJob() {
  const job = await fetchCurrentJob();
  if (job?.done && job.taskId) ackJob(job.taskId);
}

async function runAsyncTask({ button, startPath, startBody, onSuccess }) {
  await ackFinishedCurrentJob();
  activeJobKind = kindFromStartPath(startPath, startBody);
  const controller = startWorkingIndicator(button, "Working…");
  activeJobController = controller;
  jobWatchActive = true;
  try {
    // Start task first (should return quickly), then poll for stages+completion.
    const startRes = await api(startPath, {
      method: "POST",
      body: JSON.stringify(startBody),
    });

    const taskId = startRes.taskId;
    if (!taskId) throw new Error("Missing taskId from server.");
    watchingJobId = taskId;

    controller.setProgress({ stage: "Queued…", progress: { percent: 0, current: 0, total: 0, phase: "fetch" } });
    await waitForTask(taskId, controller, (result) => {
      applyBoardFromResult(result);
      onSuccess(result);
    });
    ackJob(taskId);
  } catch (err) {
    append("error", String(err.message || err));
  } finally {
    jobWatchActive = false;
    watchingJobId = null;
    activeJobKind = null;
    activeJobController = null;
    controller.stop();
  }
}

function syncWriteUi(flags = {}) {
  if (typeof flags.allowWriteActions === "boolean") {
    allowWriteActions = flags.allowWriteActions;
  }
  if (typeof flags.writeDryRun === "boolean") {
    writeDryRun = flags.writeDryRun;
  }
  const tip = allowWriteActions
    ? writeDryRun
      ? "Dry-run mode: deletes are simulated only"
      : "Moves selected Suggested delete cards to Gmail Trash"
    : "Set ALLOW_WRITE_ACTIONS=true in .env and restart to enable deletes";
  deleteAllBtn.title = tip;
  undoBtn.title = allowWriteActions
    ? "Undo last Trash move"
    : "Set ALLOW_WRITE_ACTIONS=true in .env and restart to enable undo";
  updateDeleteAllButton();
  const busy = isBoardBusy();
  document.querySelectorAll(
    "[data-delete-btn], [data-keep-btn], [data-move-delete-btn]",
  ).forEach((btn) => {
    if (btn.dataset.keepBtn != null || btn.dataset.moveDeleteBtn != null) {
      btn.disabled = busy;
      if (btn.dataset.moveDeleteBtn != null) {
        btn.title = busy
          ? "Wait for the current action to finish"
          : "Move to Suggested delete for training";
      }
      return;
    }
    if (btn.dataset.deleteBtn != null) {
      btn.disabled = !allowWriteActions || busy;
      btn.title = busy
        ? "Wait for the current action to finish"
        : tip;
    }
  });
  document
    .querySelectorAll(
      "[data-group-delete], [data-subtype-delete], [data-group-keep], [data-subtype-keep]",
    )
    .forEach((btn) => {
      const isDelete =
        btn.dataset.groupDelete != null || btn.dataset.subtypeDelete != null;
      btn.disabled = isDelete ? !allowWriteActions || busy : busy;
    });
}

/** Clear in-flight flag and refresh disabled/title state without wiping the board. */
function endBoardAction() {
  actionInFlight = false;
  syncWriteUi();
  updateDeleteAllButton();
  syncSenderSelectionBar(cardsForVisibleTabs(allCards));
}

function updateDeleteAllButton() {
  const tabCards = cardsForVisibleTabs(allCards);
  const deleteCards = tabCards.filter(isDeleteCard);
  const n =
    boardView === "columns"
      ? document.querySelectorAll("#col-Delete .card").length
      : deleteCards.length;
  const keepN =
    boardView === "columns"
      ? document.querySelectorAll("#col-Keep .card").length
      : tabCards.length - deleteCards.length;
  deleteAllBtn.textContent = `Delete all ${n}`;
  deleteAllBtn.disabled = !allowWriteActions || n === 0 || isBoardBusy();
  const keepCount = document.getElementById("count-keep");
  const delCount = document.getElementById("count-delete");
  if (keepCount) keepCount.textContent = String(keepN);
  if (delCount) delCount.textContent = String(n);
}

function updateUndoButton(available) {
  undoBtn.disabled = !allowWriteActions || !available;
}

function formatStatusLine(s, fetchedOverride) {
  const fetched =
    typeof fetchedOverride === "number"
      ? fetchedOverride
      : typeof s.fetchedCount === "number"
        ? s.fetchedCount
        : 0;
  const fixtureBit =
    s.mailMode === "fixture" && s.fixtureCount
      ? ` · Samples: ${s.fixtureCount}`
      : "";
  return `Mode: ${s.mailMode} · Model: ${s.llmModel} · Fetched: ${fetched}${fixtureBit} · LLM batch: ${s.mailBatchSize} · Writes: ${
    s.allowWriteActions ? (s.writeDryRun ? "dry-run" : "on") : "off"
  }`;
}

/**
 * Days: empty / 0 / invalid → null (all-time, no day clamp).
 * Positive → first-window filter for the opening Triage batch only.
 */
function readLookbackDays() {
  const raw = String(mailLookbackEl?.value ?? "").trim();
  if (!raw) return null;
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return null;
  return Math.min(365, Math.floor(n));
}

function readScopeOptions() {
  const lookbackDays = readLookbackDays();
  const limit = Math.max(
    1,
    Math.min(500, Number(mailFetchLimitEl.value) || 200),
  );
  return {
    lookbackDays,
    limit,
    scope: selectedScope || "primary",
    mailbox: "gmail",
  };
}

function syncScopeButtons() {
  for (const btn of mailScopeSeg.querySelectorAll(".scope-btn")) {
    btn.classList.toggle("active", btn.dataset.scope === selectedScope);
  }
}

function applyScopeDefaults(s) {
  if (!localStorage.getItem("mailScope") && s.mailScope) {
    selectedScope = s.mailScope;
  }
  // Do not overwrite an explicit empty Days (all-time) or Sender Search default.
  if (
    boardView !== "sender" &&
    s.mailLookbackDays &&
    String(mailLookbackEl.value).trim() !== "" &&
    !localStorage.getItem("mailLookbackColumns")
  ) {
    mailLookbackEl.value = String(s.mailLookbackDays);
    savedColumnsLookback = String(s.mailLookbackDays);
  }
  if (s.mailFetchLimit) mailFetchLimitEl.value = String(s.mailFetchLimit);
  syncScopeButtons();
}

function formatApproxCount(n, approximate) {
  if (typeof n !== "number" || !Number.isFinite(n)) return "—";
  const rounded = Math.max(0, Math.floor(n));
  return approximate ? `≈${rounded}` : String(rounded);
}

function persistMailboxStats(stats) {
  if (!stats?.ok) return;
  try {
    localStorage.setItem(MAILBOX_STATS_STORAGE_KEY, JSON.stringify(stats));
  } catch {
    // Ignore quota / private-mode failures.
  }
}

function restoreMailboxStatsCache() {
  try {
    const raw = localStorage.getItem(MAILBOX_STATS_STORAGE_KEY);
    if (!raw) return;
    const stats = JSON.parse(raw);
    if (stats?.ok) renderMailboxStats(stats);
  } catch {
    // Stay on the default Mailbox line until the live stats request returns.
  }
}

function renderMailboxStats(stats) {
  lastMailboxStats = stats && stats.ok ? stats : stats;
  persistMailboxStats(stats);
  if (!mailboxStatsEl) return;
  if (!stats || !stats.ok) {
    mailboxStatsEl.textContent = stats?.error
      ? `Mailbox: unavailable (${stats.error})`
      : "Mailbox: —";
    mailboxStatsEl.title = stats?.note || "Mailbox counts for selected tab(s)";
    return;
  }
  const approx = Boolean(stats.approximate);
  const unread = formatApproxCount(stats.selectedUnread, approx);
  const total = formatApproxCount(stats.selectedTotal, approx);
  const tabs = (stats.tabs || [])
    .map(
      (t) =>
        `${t.tab} ${formatApproxCount(t.unread, t.approximate || approx)} unread / ${formatApproxCount(t.total, t.approximate || approx)}`,
    )
    .join(" · ");
  const inboxBit =
    typeof stats.inboxUnread === "number" || typeof stats.inboxTotal === "number"
      ? ` · inbox ${formatApproxCount(stats.inboxUnread, false)} unread / ${formatApproxCount(stats.inboxTotal, false)}`
      : "";
  mailboxStatsEl.textContent = `Selected: ${unread} unread / ${total} total${inboxBit}`;
  mailboxStatsEl.title =
    (tabs ? `${tabs}. ` : "") +
    (stats.note ||
      "Tab counts from Gmail SEARCH may be approximate; INBOX STATUS is more reliable for the whole mailbox.");
  mailboxStatsEl.classList.toggle("is-approx", approx);
}

async function refreshMailboxStats() {
  const tabs = visibleBoardTabs();
  const scope = readScopeOptions().scope;
  const qs = new URLSearchParams();
  if (tabs.length) qs.set("tabs", tabs.join(","));
  else if (scope) qs.set("scope", scope);
  try {
    const stats = await api(`/api/mail/stats?${qs.toString()}`);
    renderMailboxStats(stats);
    syncLoadNextButton();
  } catch (err) {
    renderMailboxStats({
      ok: false,
      tabs: [],
      selectedTotal: 0,
      selectedUnread: 0,
      approximate: true,
      error: String(err.message || err),
    });
  }
}

function syncTestGmailButton() {
  if (!testGmailBtn) return;
  const liveOk =
    lastStatus?.mailMode === "live" &&
    lastConn?.ok === true &&
    (lastConn.source === "fetch" || lastConn.source === "test" || lastConn.inboxCount != null);
  const redundant =
    liveOk ||
    (lastStatus?.mailMode === "live" &&
      lastConn?.ok === true &&
      (Number(lastStatus.fetchedCount) > 0 || Number(lastConn.inboxCount) > 0));
  testGmailBtn.classList.toggle("is-redundant", Boolean(redundant));
  testGmailBtn.hidden = Boolean(redundant);
  testGmailBtn.disabled = false;
  testGmailBtn.title =
    lastStatus?.mailMode === "fixture"
      ? "Fixture mode: simulated connection test"
      : lastStatus?.gmailConfigured
        ? redundant
          ? "Live fetch already succeeded — connection looks fine"
          : "IMAP read-only login check"
        : "Set GMAIL_USER and GMAIL_APP_PASSWORD in .env first";
}

function setConnStatus(result) {
  lastConn = result;
  if (!result) {
    const liveWithMail =
      lastStatus?.mailMode === "live" &&
      lastStatus?.gmailConfigured &&
      Number(lastStatus.fetchedCount) > 0;
    if (liveWithMail) {
      // Prefer not to nag "not tested" when the board already has live mail.
      connStatusEl.textContent = `Gmail: live · ${lastStatus.fetchedCount} on board`;
      connStatusEl.className = "conn-status ok";
      lastConn = {
        ok: true,
        inboxCount: lastStatus.fetchedCount,
        source: "fetch",
      };
    } else if (lastStatus?.mailMode === "fixture") {
      connStatusEl.textContent = "Gmail: fixture mode";
      connStatusEl.className = "conn-status";
    } else if (lastStatus?.gmailConfigured) {
      connStatusEl.textContent = "Gmail: configured · not tested";
      connStatusEl.className = "conn-status";
    } else {
      connStatusEl.textContent = "Gmail: not configured";
      connStatusEl.className = "conn-status";
    }
    syncTestGmailButton();
    return;
  }
  if (result.ok) {
    const n = result.inboxCount ?? "?";
    const unreadBit =
      typeof result.inboxUnread === "number"
        ? ` · ${result.inboxUnread} unread`
        : "";
    connStatusEl.textContent =
      result.source === "fetch"
        ? `Gmail: ok · fetched ${n}${unreadBit}`
        : `Gmail: connected · inbox ${n}${unreadBit}`;
    connStatusEl.className = "conn-status ok";
  } else {
    connStatusEl.textContent = `Gmail: ${result.errorCode || "error"} — ${
      result.error || "failed"
    }`;
    connStatusEl.className = "conn-status bad";
  }
  syncTestGmailButton();
}

async function refreshStatus(fetchedOverride) {
  const s = await api("/api/status");
  lastStatus = s;
  allowWriteActions = Boolean(s.allowWriteActions);
  writeDryRun = Boolean(s.writeDryRun);
  applyScopeDefaults(s);
  statusEl.textContent = formatStatusLine(s, fetchedOverride);
  syncWriteUi({
    allowWriteActions: s.allowWriteActions,
    writeDryRun: s.writeDryRun,
  });
  if (s.lastConnectionTest) setConnStatus(s.lastConnectionTest);
  else setConnStatus(null);
}

function renderDigestSummary(summary) {
  const whenEl = document.getElementById("digest-when");
  const headlineEl = document.getElementById("digest-headline");
  const countsEl = document.getElementById("digest-counts");
  const importantEl = document.getElementById("digest-important");
  if (!whenEl || !headlineEl || !countsEl || !importantEl) return;
  if (!summary) {
    whenEl.textContent = "No digest yet — run Digest or wait for 8:00.";
    headlineEl.textContent = "";
    countsEl.textContent = "";
    importantEl.innerHTML = "";
    return;
  }
  const when = summary.savedAt
    ? new Date(summary.savedAt).toLocaleString()
    : "";
  whenEl.textContent = when ? `Saved ${when}` : "Latest digest";
  headlineEl.textContent = summary.headline || "";
  const bits = [];
  bits.push(`Fetched ${summary.fetchedCount ?? 0}`);
  bits.push(`Suggested delete ${summary.deleteCount ?? 0}`);
  for (const [tab, n] of Object.entries(summary.tabCounts || {})) {
    bits.push(`${tab} ${n}`);
  }
  for (const [cat, n] of Object.entries(summary.categoryCounts || {})) {
    if (cat === "Delete") continue;
    bits.push(`${cat} ${n}`);
  }
  countsEl.innerHTML = bits
    .map((b) => `<span>${escapeHtml(b)}</span>`)
    .join("");
  importantEl.innerHTML = (summary.important || [])
    .slice(0, 6)
    .map(
      (it) =>
        `<li><strong>${escapeHtml(it.category)}</strong> — ${escapeHtml(
          it.subject,
        )} <em>(${escapeHtml(it.from)})</em></li>`,
    )
    .join("");
}

async function loadLatestDigest() {
  try {
    const res = await api("/api/digest/latest");
    renderDigestSummary(res.summary || null);
  } catch {
    renderDigestSummary(null);
  }
}

async function loadPersistedBoard() {
  try {
    const board = await api("/api/board");
    syncWriteUi({
      allowWriteActions: board.allowWriteActions,
      writeDryRun: board.writeDryRun,
    });
    updateUndoButton(Boolean(board.undoAvailable));
    const cards = Array.isArray(board.cards) ? board.cards : [];
    if (typeof board.nextOffset === "number") {
      fetchOffset = board.nextOffset;
    } else if (cards.length) {
      fetchOffset = cards.length;
    }
    if (typeof board.nextBeforeUid === "number" && board.nextBeforeUid > 1) {
      fetchBeforeUid = board.nextBeforeUid;
    }
    if (typeof board.hasMore === "boolean") {
      triageHasMore = board.hasMore;
    }
    renderBoard(cards);
    syncLoadNextButton();
    const fetched =
      typeof board.fetchedCount === "number"
        ? board.fetchedCount
        : cards.length;
    if (lastStatus) {
      statusEl.textContent = formatStatusLine(lastStatus, fetched);
    }
  } catch {
    renderBoard([]);
  }
}

async function fetchDeleteJob() {
  try {
    const payload = await getJson("/api/mail/delete-job");
    return payload?.job || null;
  } catch {
    return null;
  }
}

function rememberDeleteTask(taskId) {
  if (!taskId) return;
  try {
    localStorage.setItem(DELETE_JOB_STORAGE_KEY, taskId);
  } catch {
    // Ignore quota / private-mode failures; the server job still runs.
  }
}

function clearRememberedDeleteTask() {
  try {
    localStorage.removeItem(DELETE_JOB_STORAGE_KEY);
  } catch {
    // ignore
  }
}

function readAckedJobs() {
  const ids = new Set();
  try {
    const raw = localStorage.getItem(JOB_ACK_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        for (const id of parsed) if (typeof id === "string") ids.add(id);
      } else if (typeof parsed === "string") {
        ids.add(parsed);
      }
    }
  } catch {
    try {
      const legacy = localStorage.getItem(JOB_ACK_KEY);
      if (legacy) ids.add(legacy);
    } catch {
      // ignore
    }
  }
  try {
    const sessionId = sessionStorage.getItem(DELETE_JOB_ACK_KEY);
    if (sessionId) ids.add(sessionId);
  } catch {
    // ignore
  }
  return ids;
}

function ackJob(taskId) {
  if (!taskId) return;
  try {
    const ids = [...readAckedJobs(), taskId].filter(
      (id, i, all) => all.indexOf(id) === i,
    );
    localStorage.setItem(JOB_ACK_KEY, JSON.stringify(ids.slice(-20)));
    sessionStorage.setItem(DELETE_JOB_ACK_KEY, taskId);
  } catch {
    // ignore
  }
}

function ackDeleteTask(taskId) {
  ackJob(taskId);
}

function jobAcknowledged(taskId) {
  return readAckedJobs().has(taskId);
}

function deleteTaskAcknowledged(taskId) {
  return jobAcknowledged(taskId);
}

function applyDeleteProgress(task, controller) {
  if (controller) controller.setProgress(task);
  const removed = Array.isArray(task?.progress?.removedIds)
    ? task.progress.removedIds
    : Array.isArray(task?.result?.removedIds)
      ? task.result.removedIds
      : [];
  if (removed.length) {
    applyDeleteChunkToBoard(new Set(removed), {
      cards: task.cards || task.result?.cards,
    });
  } else if (Array.isArray(task?.cards)) {
    applyServerCards(filterRemovedCards(task.cards));
  }
}

function showDeleteResult(result) {
  if (!result) return;
  const total = Number(result.total ?? result.removedIds?.length ?? 0);
  const okCount = Number(
    result.okCount ?? result.removedIds?.length ?? 0,
  );
  const failCount = Number(result.failCount ?? 0);
  const dryRun = Boolean(result.dryRun);
  updateUndoButton(Boolean(result.undoneAvailable));
  if (Array.isArray(result.cards)) {
    applyDeleteChunkToBoard(new Set(result.removedIds || []), result);
  }
  const msg = dryRun
    ? `Dry-run: simulated trash for ${okCount} of ${total} — Gmail unchanged.`
    : okCount === total
      ? `Moved ${okCount} message${okCount === 1 ? "" : "s"} to Trash (recoverable ~30 days).`
      : `Moved ${okCount} of ${total} to Trash${failCount ? ` · ${failCount} failed` : ""}.`;
  showToast(msg, dryRun ? "warn" : failCount ? "warn" : "ok");
  append("system", msg);
  if (failCount) {
    const failMsg = `${failCount} delete${failCount === 1 ? "" : "s"} failed.`;
    showToast(failMsg, "err");
    append("error", failMsg);
  }
}

async function pollDeleteTask(taskId, controller, totalHint) {
  const pollMs = 200;
  void totalHint;

  while (true) {
    let t = null;
    try {
      t = await getJson(`/api/tasks/${encodeURIComponent(taskId)}`);
    } catch (err) {
      if (isMissingTaskError(err)) throw err;
      // Hidden tab or a dropped poll is not a server cancel. Keep watching.
      await sleepMs(pollMs);
      continue;
    }
    applyDeleteProgress(t, controller);

    if (t.done) {
      if (t.error) throw new Error(String(t.error));
      return t.result;
    }

    await sleepMs(pollMs);
  }
}

async function watchDeleteTask(taskId, totalHint, existingController, elapsedSeconds) {
  actionInFlight = true;
  deleteAllBtn.disabled = true;
  rememberDeleteTask(taskId);
  watchingJobId = taskId;
  jobWatchActive = true;
  activeJobKind = "delete";
  const controller =
    existingController ||
    startWorkingIndicator(deleteAllBtn, "Moving to Trash", {
      mode: "delete",
      mainLabel: "Deleting",
      elapsedSeconds,
    });
  activeJobController = controller;
  if (!existingController) {
    controller.setProgress({
      stage: "Moving to Trash",
      progress: {
        phase: "delete",
        current: 0,
        total: Math.max(0, Number(totalHint) || 0),
        percent: 0,
        label: "Moving to Trash",
      },
    });
  }
  syncSenderSelectionBar(cardsForVisibleTabs(allCards));

  try {
    const result = await pollDeleteTask(taskId, controller, totalHint);
    showDeleteResult(result);
    ackDeleteTask(taskId);
    clearRememberedDeleteTask();
    return result;
  } catch (err) {
    const msg = String(err.message || err);
    showToast(msg, "err");
    append("error", msg);
    return null;
  } finally {
    actionInFlight = false;
    jobWatchActive = false;
    watchingJobId = null;
    activeJobKind = null;
    activeJobController = null;
    controller.stop();
    updateDeleteAllButton();
    syncSenderSelectionBar(cardsForVisibleTabs(allCards));
  }
}

async function fetchCurrentJob() {
  try {
    const payload = await getJson("/api/jobs/current");
    return payload?.job || null;
  } catch {
    return null;
  }
}

function applyJobCards(job) {
  if (!job) return;
  if (job.kind === "delete") {
    applyDeleteProgress(job, null);
    return;
  }
  const incoming = Array.isArray(job.cards) ? job.cards : [];
  if (!incoming.length) return;
  if (job.kind === "load-more" && allCards.length) {
    const byId = new Map(allCards.map((c) => [c.messageId, c]));
    for (const c of incoming) {
      if (c && c.messageId) byId.set(c.messageId, c);
    }
    applyServerCards([...byId.values()]);
    return;
  }
  applyServerCards(incoming);
}

function jobButton(job) {
  if (job?.kind === "delete") return deleteAllBtn;
  if (job?.kind === "digest") return digestBtn;
  if (job?.kind === "chat") return sendBtn;
  if (job?.kind === "load-more" && btnLoadNextBatch) return btnLoadNextBatch;
  return triageBtn;
}

async function watchMailboxJob(job) {
  const button = jobButton(job);
  activeJobKind = job.kind || "triage";
  const controller = startWorkingIndicator(button, job.stage || "Working…", {
    elapsedSeconds: job.elapsedSeconds,
  });
  activeJobController = controller;
  jobWatchActive = true;
  watchingJobId = job.taskId;
  controller.setProgress(job);
  try {
    await waitForTask(job.taskId, controller, (result) => {
      applyBoardFromResult(result);
      if (job.kind === "digest") {
        if (result?.summary) renderDigestSummary(result.summary);
        else void loadLatestDigest();
      }
      if (job.kind === "chat" && result?.reply) {
        append("agent", result.reply);
      }
    });
    ackJob(job.taskId);
  } catch (err) {
    append("error", String(err.message || err));
  } finally {
    jobWatchActive = false;
    watchingJobId = null;
    activeJobKind = null;
    activeJobController = null;
    controller.stop();
  }
}

async function applyFinishedJob(job) {
  if (!job?.taskId) return;
  if (job.error) {
    if (!jobAcknowledged(job.taskId)) {
      showToast(String(job.error), "err");
      append("error", String(job.error));
      ackJob(job.taskId);
    }
    if (job.kind === "delete") clearRememberedDeleteTask();
    return;
  }
  if (job.kind === "delete") {
    if (job.result && !jobAcknowledged(job.taskId)) {
      showDeleteResult(job.result);
      ackJob(job.taskId);
    } else if (Array.isArray(job.result?.cards || job.cards)) {
      applyServerCards(filterRemovedCards(job.result?.cards || job.cards));
    }
    clearRememberedDeleteTask();
    return;
  }
  if (job.result) applyBoardFromResult(job.result);
  else if (Array.isArray(job.cards)) applyServerCards(job.cards);
  if (!jobAcknowledged(job.taskId) && job.kind === "digest" && job.result?.summary) {
    renderDigestSummary(job.result.summary);
  }
  ackJob(job.taskId);
}

async function resumeCurrentJobIfAny() {
  if (jobWatchActive) return;
  let job = await fetchCurrentJob();
  if (!job) {
    const deleteJob = await fetchDeleteJob();
    job = deleteJob;
  }
  if (!job?.taskId) {
    try {
      const remembered = localStorage.getItem(DELETE_JOB_STORAGE_KEY);
      if (remembered) {
        job = await getJson(`/api/tasks/${encodeURIComponent(remembered)}`);
      }
    } catch {
      clearRememberedDeleteTask();
      return;
    }
  }
  if (!job?.taskId) return;

  applyJobCards(job);

  if (!job.done) {
    if (job.kind === "delete") {
      await watchDeleteTask(
        job.taskId,
        job.progress?.total || job.result?.total || 0,
        null,
        job.elapsedSeconds,
      );
      return;
    }
    await watchMailboxJob(job);
    return;
  }

  await applyFinishedJob(job);
}

async function resumeDeleteJobIfAny() {
  await resumeCurrentJobIfAny();
}

async function catchUpCurrentJob() {
  if (appSection.hidden) return;
  if (jobWatchActive && watchingJobId) {
    try {
      const t = await getJson(`/api/tasks/${encodeURIComponent(watchingJobId)}`);
      if (t?.kind === "delete") applyDeleteProgress(t, activeJobController);
      else if (t) {
        if (activeJobController) activeJobController.setProgress(t);
        else applyJobCards(t);
      }
      if (!lastMailboxStats?.ok) void refreshMailboxStats();
    } catch {
      // Watcher loop keeps retrying.
    }
    return;
  }
  await resumeCurrentJobIfAny();
}

async function enterApp() {
  loginSection.hidden = true;
  appSection.hidden = false;
  workIndicator.hidden = true;
  setChatOpen(false);
  await refreshStatus();
  // Sender Search → all-time Days; Keep/Delete keeps / restores a day window.
  if (boardView === "sender") {
    applyLookbackForBoardView("sender");
    ensureSenderSearchFetchLimit();
  }
  syncBoardViewUi();
  restoreMailboxStatsCache();
  syncLoadNextButton();
  await loadPersistedBoard();
  // Restore mailbox counts before waiting on a resumed job. Resume watches
  // until the server finishes, so stats must not wait until then.
  const statsRefresh = refreshMailboxStats();
  await resumeCurrentJobIfAny();
  await statsRefresh;
  await loadLatestDigest();
  append(
    "system",
    "Unlocked. Triage loads a batch of headers (Emails, default 200). Load next continues the UID walk. Days is an optional first-window filter (empty = all-time; Sender Search defaults to all-time). Mailbox shows ≈ unread/total for selected tabs. Deletes stay Trash-only.",
  );
  void refreshMailboxStats();
}

loginForm.addEventListener("submit", async (e) => {
  e.preventDefault();
  loginError.hidden = true;
  try {
    await api("/api/login", {
      method: "POST",
      body: JSON.stringify({ token: document.getElementById("token").value }),
    });
    await enterApp();
  } catch (err) {
    loginError.hidden = false;
    loginError.textContent = String(err.message || err);
  }
});

async function tryRestoreSession() {
  try {
    const res = await fetch("/api/status");
    if (!res.ok) return;
    await enterApp();
  } catch {
    // Stay on the login form.
  }
}

chatToggleBtn.addEventListener("click", () => {
  setChatOpen(chatDrawer.hidden);
});
chatCloseBtn.addEventListener("click", () => setChatOpen(false));

chatForm.addEventListener("submit", async (e) => {
  e.preventDefault();
  const message = messageInput.value.trim();
  if (!message) return;
  messageInput.value = "";
  append("you", message);

  await runAsyncTask({
    button: sendBtn,
    startPath: "/api/chat-async",
    startBody: { message },
    onSuccess: (result) => {
      applyBoardFromResult(result);
      append("agent", result.reply || "(empty reply)");
    },
  });
});

function escapeHtml(s) {
  return String(s)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#039;");
}

const GMAIL_BOARD_TABS = ["Primary", "Promotions", "Social", "Updates"];

function loadSelectedBoardTabs(fallbackTab) {
  try {
    const raw = localStorage.getItem("boardTabs");
    if (raw) {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        const tabs = GMAIL_BOARD_TABS.filter((t) => parsed.includes(t));
        if (tabs.length) return tabs;
      }
    }
  } catch {
    // ignore
  }
  const one = GMAIL_BOARD_TABS.includes(fallbackTab) ? fallbackTab : "Primary";
  return [one];
}

selectedBoardTabs = loadSelectedBoardTabs(activeBoardTab);

function persistSelectedBoardTabs() {
  localStorage.setItem("boardTabs", JSON.stringify(selectedBoardTabs));
  localStorage.setItem("boardTab", activeBoardTab);
}

function visibleBoardTabs() {
  if (boardView === "sender") {
    return selectedBoardTabs.length ? selectedBoardTabs : [activeBoardTab];
  }
  return [activeBoardTab];
}

function formatTabList(tabs) {
  const list = tabs?.length ? tabs : ["Primary"];
  if (list.length === 1) return list[0];
  if (list.length === 2) return `${list[0]} + ${list[1]}`;
  return `${list.slice(0, -1).join(", ")} + ${list[list.length - 1]}`;
}

function cardsForVisibleTabs(cards) {
  const want = new Set(visibleBoardTabs());
  return (cards || []).filter((c) => want.has(c.gmailTab || "Primary"));
}

function categoryLabel(k) {
  if (k === "Personal") return "Personal";
  if (k === "Delete") return "Junk";
  if (k === "Updates") return "Updates";
  if (k === "Promotions") return "Promo";
  return k || "Other";
}

function actionBadgeClass(action) {
  return `badge-action-${action}`;
}

function isDeleteCard(card) {
  return card.category === "Delete" || card.action === "delete";
}

function createCardElement(card) {
  const el = document.createElement("div");
  el.className = "card";
  el.dataset.messageId = card.messageId;
  el.dataset.sender = card.from;
  el.dataset.originalCategory = card.category;
  el.dataset.originalAction = card.action;
  el.dataset.bucket = isDeleteCard(card) ? "delete" : "keep";

  const importantInitial = Boolean(card.important);
  const summary = card.summary ?? "";
  const conf =
    typeof card.deleteConfidence === "number"
      ? ` · ${Math.round(card.deleteConfidence * 100)}%`
      : "";
  const whyLine = Array.isArray(card.whySignals) && card.whySignals.length
    ? card.whySignals.slice(0, 2).join(", ")
    : card.deleteReason
      ? card.deleteReason
      : "";
  const whyHtml = whyLine
    ? `<div class="card-why"><strong>Why:</strong> ${escapeHtml(whyLine)}${escapeHtml(conf)}</div>`
    : "";

  const gmailBits = [];
  if (card.gmailTab) gmailBits.push(card.gmailTab);
  const metaBadges = `
    <div class="gmail-labels">
      ${gmailBits
        .map(
          (lab) =>
            `<span class="badge badge-gmail badge-gmail-${escapeHtml(
              String(lab).toLowerCase().replace(/[^a-z0-9]+/g, "-"),
            )}">${escapeHtml(lab)}</span>`,
        )
        .join("")}
      <span class="badge badge-category" title="Heuristic category (not a board column)">${escapeHtml(
        categoryLabel(card.category),
      )}</span>
      ${
        card.hasListUnsubscribe
          ? `<span class="badge badge-gmail badge-unsub" title="List-Unsubscribe present">Unsub</span>`
          : ""
      }
      ${
        card.unread
          ? `<span class="badge badge-gmail badge-unread">Unread</span>`
          : ""
      }
      <span class="badge badge-important" data-important-badge ${
        importantInitial ? "" : "hidden"
      }>Important</span>
    </div>`;

  const boardBusy = isBoardBusy();
  const writeTip = boardBusy
    ? "Wait for the current action to finish"
    : allowWriteActions
      ? writeDryRun
        ? "Dry-run: simulated only"
        : "Move to Gmail Trash (recoverable)"
      : "Set ALLOW_WRITE_ACTIONS=true in .env and restart";

  const deleteActions = isDeleteCard(card)
    ? `<div class="card-delete-actions">
        <button type="button" class="danger" data-delete-btn ${
          allowWriteActions && !boardBusy ? "" : "disabled"
        } title="${escapeHtml(writeTip)}">Delete</button>
        <button type="button" class="secondary" data-keep-btn ${
          boardBusy ? "disabled" : ""
        }>Keep</button>
      </div>`
    : `<div class="card-delete-actions">
        <button type="button" class="secondary" data-move-delete-btn ${
          boardBusy ? "disabled" : ""
        } title="${escapeHtml(
          boardBusy
            ? "Wait for the current action to finish"
            : "Move to Suggested delete for training",
        )}">Move to delete</button>
      </div>`;

  el.innerHTML = `
    <div class="card-top">
      <div style="min-width: 0;">
        <div class="card-from">${escapeHtml(card.from)}</div>
        <div class="card-subject">${escapeHtml(card.subject)}</div>
      </div>
      <div class="badges">
        <span class="badge ${escapeHtml(
          actionBadgeClass(card.action),
        )}" data-action-badge>${escapeHtml(
          isDeleteCard(card) ? "Delete" : "Keep",
        )}</span>
      </div>
    </div>
    ${metaBadges}
    ${whyHtml}
    <div class="card-summary">${escapeHtml(summary)}</div>
    ${deleteActions}
    <div class="feedback">
      <div class="thumb-row">
        <button type="button" class="thumb-btn" data-vote="up">Thumbs up</button>
        <button type="button" class="thumb-btn" data-vote="down">Thumbs down</button>
      </div>
      <label class="important-row">
        <input class="important-toggle" type="checkbox" ${
          importantInitial ? "checked" : ""
        } />
        Mark important
      </label>
    </div>
  `;

  return el;
}

function ensureEmptyPlaceholders(ids) {
  for (const id of ids) {
    const col = document.getElementById(id);
    if (!col) continue;
    const hasCards = col.querySelector(".card") !== null;
    let empty = col.querySelector(".empty-column");
    if (!hasCards) {
      if (!empty) {
        empty = document.createElement("div");
        empty.className = "empty-column";
        empty.textContent = "No emails";
        col.appendChild(empty);
      }
    } else if (empty) {
      empty.remove();
    }
  }
}

function updateTabCounts(cards) {
  const counts = Object.fromEntries(GMAIL_BOARD_TABS.map((t) => [t, 0]));
  for (const c of cards || []) {
    const tab = c.gmailTab || "Primary";
    if (counts[tab] != null) counts[tab] += 1;
  }
  for (const tab of GMAIL_BOARD_TABS) {
    const el = document.querySelector(`[data-count-for="${tab}"]`);
    if (el) el.textContent = String(counts[tab] || 0);
  }
  const activeSet = new Set(visibleBoardTabs());
  for (const btn of gmailTabBar.querySelectorAll(".gmail-tab")) {
    const on = activeSet.has(btn.dataset.boardTab);
    btn.classList.toggle("active", on);
    btn.setAttribute("aria-pressed", on ? "true" : "false");
  }
  gmailTabBar.classList.toggle("multi-select", boardView === "sender");
  gmailTabBar.setAttribute(
    "aria-label",
    boardView === "sender"
      ? "Gmail tabs — multi-select for Sender Search"
      : "Gmail buckets",
  );
}

// Mirrors src/mail/sender-groups.ts heuristics (keep in sync for fixture demos).
const ORDER_RE =
  /\b(order\s*#?\s*\d+|your order|ordered|order confirmation|preparing your order|order (?:has been )?placed|thanks for (?:your )?order)\b/i;
const SHIPPING_RE =
  /\b(shipped|shipping|out for delivery|delivered|tracking|track your package|package (?:was )?delivered|on the way|in transit)\b/i;
const RECEIPT_RE =
  /\b(receipt|invoice|payment (?:of|received)|your receipt|paid|billing statement|purchase confirmation)\b/i;
const PROMO_RE =
  /(sale|% off|\$\d+|last hours?|last chance|shop now|free shipping|deal|flash|coupon|promo|ends tonight|from \$\d+)/i;
const BULK_SENDER_RE =
  /(noreply|no-reply|no_reply|donotreply|do-not-reply|newsletter|digest|notify|notifications?|marketing|promo|offers?|info@|information@|hello@|hi@|team@|news@|mailer|updates@|sales@)/i;
const SHARED_MAIL_HOSTS = new Set([
  "gmail.com",
  "googlemail.com",
  "yahoo.com",
  "ymail.com",
  "outlook.com",
  "hotmail.com",
  "live.com",
  "msn.com",
  "icloud.com",
  "me.com",
  "mac.com",
  "aol.com",
  "proton.me",
  "protonmail.com",
  "pm.me",
  "hey.com",
  "fastmail.com",
]);
const MULTI_PART_TLDS = new Set([
  "co.uk",
  "org.uk",
  "ac.uk",
  "gov.uk",
  "com.au",
  "net.au",
  "co.nz",
  "co.jp",
  "com.br",
  "co.in",
]);
const MARKETING_LABELS = new Set([
  "email",
  "mail",
  "e",
  "m",
  "go",
  "click",
  "news",
  "newsletter",
  "updates",
  "info",
  "notify",
  "notification",
  "notifications",
  "marketing",
  "promo",
  "offers",
  "hello",
  "team",
  "noreply",
  "no-reply",
  "support",
  "help",
  "billing",
  "account",
  "store",
  "shop",
  "md",
  "em",
  "nl",
  "list",
  "lists",
  "send",
  "sender",
  "smtp",
  "bounce",
]);
const EXAMPLE_ROOTS = new Set(["example.com", "example.org", "example.net"]);
const LOW_VOLUME_BUCKET_KEY = "__other_low_volume__";
const LOW_VOLUME_BUCKET_LABEL = "Occasional senders";
const LOW_VOLUME_BUCKET_HINT =
  "Senders with only 1–2 emails that aren’t clear cleanup targets";
const BRAND_LABELS = {
  google: "Google",
  amazon: "Amazon",
  creditkarma: "Credit Karma",
  youtube: "YouTube",
  microsoft: "Microsoft",
  apple: "Apple",
  facebook: "Facebook",
  meta: "Meta",
  linkedin: "LinkedIn",
  netflix: "Netflix",
  paypal: "PayPal",
  ebay: "eBay",
  walmart: "Walmart",
  target: "Target",
};

function registrableDomainClient(domain) {
  const d = String(domain || "")
    .toLowerCase()
    .replace(/^\.+|\.+$/g, "")
    .trim();
  if (!d || d === "unknown") return "unknown";
  let parts = d.split(".").filter(Boolean);
  while (parts.length > 2 && MARKETING_LABELS.has(parts[0])) {
    parts = parts.slice(1);
  }
  if (parts.length <= 2) return parts.join(".");
  const last2 = parts.slice(-2).join(".");
  if (MULTI_PART_TLDS.has(last2) || EXAMPLE_ROOTS.has(last2)) {
    return parts.slice(-3).join(".");
  }
  return last2;
}

function normalizeBrandTokenClient(name) {
  return String(name || "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "");
}

function domainBrandTokenClient(domain) {
  const root = registrableDomainClient(domain);
  if (root === "unknown") return "";
  const labels = root.split(".").filter(Boolean);
  return normalizeBrandTokenClient(labels[0] || root);
}

function brandsAlignClient(a, b) {
  if (!a || !b) return false;
  if (a === b) return true;
  if (a.length >= 4 && b.length >= 4 && (a.includes(b) || b.includes(a))) {
    return true;
  }
  return false;
}

function brandLabelFromTokenClient(token) {
  const t = normalizeBrandTokenClient(token);
  if (!t) return "(unknown)";
  if (BRAND_LABELS[t]) return BRAND_LABELS[t];
  return t.charAt(0).toUpperCase() + t.slice(1);
}

function isExactOrDomainStyleBrandClient(name, brandToken) {
  const tok = normalizeBrandTokenClient(name);
  const token = normalizeBrandTokenClient(brandToken);
  if (!tok || !token) return false;
  if (tok === token) return true;
  return tok === `${token}com` || tok === `${token}net` || tok === `${token}org`;
}

function isProductLineNameClient(name, brandToken) {
  const tok = normalizeBrandTokenClient(name);
  const token = normalizeBrandTokenClient(brandToken);
  if (!tok || !token || token.length < 4) return false;
  if (tok === token) return false;
  return tok.includes(token);
}

function preferBrandDisplayNameClient(names, brandToken, domain) {
  const token = normalizeBrandTokenClient(brandToken);
  const cleaned = names
    .map((n) => String(n || "").trim())
    .filter((n) => n && !n.includes("@"));
  if (!cleaned.length) return brandLabelFromTokenClient(token);
  const exact = cleaned.filter((n) =>
    isExactOrDomainStyleBrandClient(n, token),
  );
  if (exact.length) {
    if (BRAND_LABELS[token]) return BRAND_LABELS[token];
    exact.sort((a, b) => {
      const space = (b.includes(" ") ? 1 : 0) - (a.includes(" ") ? 1 : 0);
      if (space !== 0) return space;
      return a.length - b.length;
    });
    return exact[0];
  }
  const productLines = cleaned.filter((n) =>
    isProductLineNameClient(n, token),
  );
  if (productLines.length && !SHARED_MAIL_HOSTS.has(domain) && token) {
    return brandLabelFromTokenClient(token);
  }
  cleaned.sort((a, b) => {
    const space = (b.includes(" ") ? 1 : 0) - (a.includes(" ") ? 1 : 0);
    if (space !== 0) return space;
    return b.length - a.length;
  });
  return cleaned[0];
}

function parseSenderClient(from) {
  const raw = String(from || "").trim();
  const angle = /^(.*?)\s*<([^>]+)>\s*$/.exec(raw);
  let displayName = "";
  let email = "";
  if (angle) {
    displayName = angle[1].replace(/^["']|["']$/g, "").trim();
    email = angle[2].trim().toLowerCase();
  } else if (raw.includes("@")) {
    email = raw.toLowerCase();
    displayName = raw.split("@")[0] || "";
  } else {
    displayName = raw;
  }
  const rawDomain = email.includes("@")
    ? email.split("@").pop().toLowerCase()
    : "unknown";
  const domain = registrableDomainClient(rawDomain);
  const local = email.includes("@") ? email.split("@")[0] : "";
  const brandFromDomain = domainBrandTokenClient(domain);
  const brandFromName = normalizeBrandTokenClient(
    displayName || local || "unknown",
  );
  let clusterBrand = brandFromName || brandFromDomain || "unknown";
  if (!SHARED_MAIL_HOSTS.has(domain)) {
    if (
      brandsAlignClient(brandFromName, brandFromDomain) ||
      !displayName ||
      BULK_SENDER_RE.test(from || "") ||
      BULK_SENDER_RE.test(local)
    ) {
      clusterBrand = brandFromDomain || brandFromName || clusterBrand;
    }
  }
  const prettyName =
    displayName ||
    brandLabelFromTokenClient(brandFromDomain || clusterBrand) ||
    email ||
    "(unknown)";
  const groupDisplayName = !SHARED_MAIL_HOSTS.has(domain)
    ? preferBrandDisplayNameClient(
        [displayName, prettyName].filter(Boolean),
        clusterBrand,
        domain,
      )
    : prettyName;
  return {
    displayName: groupDisplayName,
    domain,
    brandToken: clusterBrand,
    key: `${clusterBrand}|${domain}`,
  };
}

/** Largest email count first; ties by readable name. */
function compareByCountDescThenNameClient(aCount, bCount, aName, bName) {
  if (bCount !== aCount) return bCount - aCount;
  return String(aName || "")
    .toLowerCase()
    .localeCompare(String(bName || "").toLowerCase());
}

function scoreCleanupClient(g) {
  const promoCount =
    g.subtypes?.find?.((s) => s.subtype === "Promo/Marketing")?.cards?.length ||
    g.promoCount ||
    0;
  let score = 0;
  const count = g.cards?.length ?? g.count ?? 0;
  score += Math.min(count, 40) * 10;
  if (count >= 5) score += 35;
  if (count >= 10) score += 45;
  if (g.hasListUnsubscribe) score += 45;
  score += promoCount * 28;
  score += (g.deleteCount || 0) * 22;
  if (g.bulkFrom) score += 15;
  if (
    count <= 2 &&
    !g.hasListUnsubscribe &&
    promoCount === 0 &&
    !(g.deleteCount > 0)
  ) {
    score -= 60;
  }
  return score;
}

function classifySubtypeClient(card) {
  if (card.senderSubtype) return card.senderSubtype;
  const blob = `${card.subject || ""} ${card.summary || ""}`;
  const labels = (card.gmailLabels || card.labels || []).map((l) =>
    String(l).toUpperCase(),
  );
  const hasPurchase = labels.some((l) => l.includes("PURCHASE"));
  const hasUnsub = Boolean(card.hasListUnsubscribe);
  const bulk = BULK_SENDER_RE.test(card.from || "");
  const promoLang = PROMO_RE.test(blob);
  const tab = card.gmailTab;
  if (SHIPPING_RE.test(blob)) return "Shipping";
  if (RECEIPT_RE.test(blob) || hasPurchase) return "Receipts";
  if (ORDER_RE.test(blob)) return "Orders";
  if (
    (hasUnsub && (promoLang || bulk)) ||
    (promoLang && bulk) ||
    (tab === "Promotions" && (promoLang || hasUnsub || bulk))
  ) {
    return "Promo/Marketing";
  }
  return "Other";
}

/** Collapsed Sender Search rows: one per sender, subtypes nested on expand. */
function rollupCardsBySender(cards) {
  const map = new Map();
  for (const card of cards) {
    const parsed = parseSenderClient(card.from);
    const subtype = classifySubtypeClient(card);
    let g = map.get(parsed.key);
    if (!g) {
      g = {
        key: parsed.key,
        displayName: parsed.displayName,
        domain: parsed.domain,
        cards: [],
        hasListUnsubscribe: false,
        listUnsubscribeUrl: null,
        deleteCount: 0,
        bulkFrom: false,
        subtypes: new Map(),
      };
      map.set(parsed.key, g);
    } else {
      g.displayName = preferBrandDisplayNameClient(
        [g.displayName, parsed.displayName],
        parsed.brandToken,
        parsed.domain || g.domain,
      );
    }
    g.cards.push(card);
    if (card.hasListUnsubscribe) g.hasListUnsubscribe = true;
    if (!g.listUnsubscribeUrl && card.listUnsubscribeUrl) {
      g.listUnsubscribeUrl = card.listUnsubscribeUrl;
    }
    if (isDeleteCard(card)) g.deleteCount += 1;
    if (BULK_SENDER_RE.test(card.from || "")) g.bulkFrom = true;
    let sub = g.subtypes.get(subtype);
    if (!sub) {
      sub = { subtype, cards: [], subjects: [] };
      g.subtypes.set(subtype, sub);
    }
    sub.cards.push(card);
    const subj = (card.subject || "(no subject)").trim();
    if (subj) sub.subjects.push(subj);
  }

  const rollups = [...map.values()].map((g) => {
    const subtypes = [...g.subtypes.values()].sort((a, b) =>
      compareByCountDescThenNameClient(
        a.cards.length,
        b.cards.length,
        a.subtype,
        b.subtype,
      ),
    );
    const shaped = { ...g, subtypes };
    shaped.cleanupScore = scoreCleanupClient(shaped);
    return shaped;
  });

  const featured = [];
  const low = [];
  for (const r of rollups) {
    if (r.cards.length <= 2 && r.cleanupScore < 20) low.push(r);
    else featured.push(r);
  }
  featured.sort((a, b) =>
    compareByCountDescThenNameClient(
      a.cards.length,
      b.cards.length,
      a.displayName,
      b.displayName,
    ),
  );

  if (!low.length) return featured;

  const bucketCards = low.flatMap((r) => r.cards);
  const bucketSubjects = [];
  for (const r of low) {
    for (const s of r.subtypes) {
      for (const subj of s.subjects) {
        if (bucketSubjects.length < 8) {
          bucketSubjects.push(`${r.displayName}: ${subj}`);
        }
      }
    }
  }
  featured.push({
    key: LOW_VOLUME_BUCKET_KEY,
    displayName: LOW_VOLUME_BUCKET_LABEL,
    domain: "",
    cards: bucketCards,
    hasListUnsubscribe: low.some((r) => r.hasListUnsubscribe),
    listUnsubscribeUrl:
      low.find((r) => r.listUnsubscribeUrl)?.listUnsubscribeUrl || null,
    deleteCount: low.reduce((n, r) => n + (r.deleteCount || 0), 0),
    cleanupScore: -1000,
    isLowVolumeBucket: true,
    hint: LOW_VOLUME_BUCKET_HINT,
    subtypes: [
      {
        subtype: "Other",
        cards: bucketCards,
        subjects: bucketSubjects,
      },
    ],
  });
  return featured;
}

/** @deprecated alias kept for tests / older call sites */
function clusterCardsBySender(cards) {
  return rollupCardsBySender(cards);
}

function currentFetchLimitLabel() {
  const n = Math.max(
    1,
    Math.min(500, Number(mailFetchLimitEl?.value) || 200),
  );
  return n;
}

function ensureSenderSearchFetchLimit() {
  const n = Number(mailFetchLimitEl?.value);
  if (!Number.isFinite(n) || n < 200) {
    mailFetchLimitEl.value = "200";
  }
}

/** Sender Search defaults Days to all-time; Keep/Delete restores prior Days. */
function applyLookbackForBoardView(view) {
  if (view === "sender") {
    const current = String(mailLookbackEl?.value ?? "").trim();
    if (current) {
      savedColumnsLookback = current;
      localStorage.setItem("mailLookbackColumns", current);
    }
    mailLookbackEl.value = "";
  } else {
    const restored =
      localStorage.getItem("mailLookbackColumns") ||
      savedColumnsLookback ||
      "14";
    mailLookbackEl.value = restored;
  }
}

function syncBoardViewUi() {
  const isSender = boardView === "sender";
  if (boardTwo) boardTwo.hidden = isSender;
  if (boardSender) boardSender.hidden = !isSender;
  if (viewColumnsBtn) {
    viewColumnsBtn.classList.toggle("active", !isSender);
    viewColumnsBtn.setAttribute("aria-pressed", isSender ? "false" : "true");
  }
  if (viewSenderBtn) {
    viewSenderBtn.classList.toggle("active", isSender);
    viewSenderBtn.setAttribute("aria-pressed", isSender ? "true" : "false");
  }
  if (boardViewTabHint) {
    boardViewTabHint.textContent = `for ${formatTabList(visibleBoardTabs())}`;
  }
}

function setBoardView(view) {
  const next = view === "sender" ? "sender" : "columns";
  if (next !== boardView) applyLookbackForBoardView(next);
  boardView = next;
  localStorage.setItem("boardView", boardView);
  if (boardView === "sender") ensureSenderSearchFetchLimit();
  syncBoardViewUi();
  syncLoadNextButton();
  renderBoard(allCards);
  void refreshMailboxStats();
}

/** Numeric unread estimate for selected tabs (or inbox fallback). */
function unreadEstimateNumber() {
  const n = lastMailboxStats?.selectedUnread;
  if (typeof n === "number" && Number.isFinite(n) && n >= 0) {
    return Math.floor(n);
  }
  const inbox = lastMailboxStats?.inboxUnread ?? lastConn?.inboxUnread;
  if (typeof inbox === "number" && inbox >= 0) return Math.floor(inbox);
  const total = lastConn?.inboxCount;
  if (typeof total === "number" && total > 0) return Math.floor(total);
  return null;
}

function unreadEstimateForCopy() {
  const n = unreadEstimateNumber();
  return n != null ? String(n) : null;
}

/** Min gmail-uid on the board — fallback Load more cursor. */
function minBoardUid() {
  let min = null;
  for (const c of allCards) {
    const m = /^gmail-uid-(\d+)$/.exec(String(c?.messageId || ""));
    if (!m) continue;
    const uid = Number(m[1]);
    if (!Number.isFinite(uid) || uid <= 1) continue;
    if (min == null || uid < min) min = uid;
  }
  return min;
}

/**
 * Stats say thousands remain for this tab query — never claim UID exhaustion.
 * Slack accounts for approximate SEARCH counts and mail already on the board.
 */
function statsSuggestMoreMail(loadedN) {
  const unread = unreadEstimateNumber();
  if (unread == null) return false;
  return unread > loadedN + 25;
}

function syncLoadNextButton() {
  const lim = currentFetchLimitLabel();
  const busy = isBoardBusy();
  const boardN = allCards.length;
  // Loaded = cumulative across Triage + Load more (fetchOffset from nextOffset).
  const loadedN = Math.max(fetchOffset, boardN);
  const inSender = boardView === "sender";
  const unreadEst = unreadEstimateForCopy();
  const ofUnread = unreadEst != null ? ` of ~${unreadEst} unread` : "";
  // Server hasMore, or unread stats still dwarf what we have loaded.
  const moreAvailable =
    triageHasMore || statsSuggestMoreMail(loadedN);
  if (moreAvailable && !triageHasMore && !fetchBeforeUid) {
    const minUid = minBoardUid();
    if (minUid != null) fetchBeforeUid = minUid;
    triageHasMore = true;
  }
  // Do not require boardN > 0 — after bulk delete the board can be empty while
  // more mail still exists at the next offset.
  const canLoad = moreAvailable && !busy;
  const exhausted =
    !moreAvailable && (boardN > 0 || fetchOffset > 0) && !busy;
  const deleting =
    busy &&
    (activeJobKind === "delete" ||
      workIndicator.classList.contains("is-delete"));
  const loadMoreRunning = busy && activeJobKind === "load-more";
  const busyWaitTitle = deleting
    ? "Wait until delete finishes"
    : loadMoreRunning
      ? "Wait until Load more finishes"
      : activeJobKind === "digest"
        ? "Wait until digest finishes"
        : activeJobKind === "chat"
          ? "Wait until chat finishes"
          : "Wait until triage finishes";
  const title = busy
    ? busyWaitTitle
    : moreAvailable
      ? `Load more · next ${lim} (newest not on board, then older UID walk)`
      : exhausted
        ? "No more matching messages in the selected tabs — mailbox walk is empty"
        : "Run Triage first, then Load more to continue the cleanup walk";
  const label = busy
    ? "Wait…"
    : moreAvailable
      ? `Load more · ${lim}`
      : exhausted
        ? "No more in selected tabs"
        : "Load more";
  let statusText = `Emails ${lim} (raise up to 500). Triage loads one batch; Days is an optional first-window filter (empty = all-time). Load more fills newest not on board, then older by UID.`;
  if (busy) {
    statusText = deleting
      ? `Delete in progress · on board ${boardN}`
      : loadMoreRunning
        ? `Load more in progress · Loaded ${loadedN}${ofUnread} · on board ${boardN}`
        : activeJobKind === "digest"
          ? `Digest in progress · on board ${boardN}`
          : activeJobKind === "chat"
            ? `Chat in progress · on board ${boardN}`
            : `Triage in progress · on board ${boardN}`;
  } else if (exhausted) {
    statusText = `Loaded ${loadedN}${ofUnread} · on board ${boardN} · no more matching UIDs in selected tabs`;
  } else if (boardN || fetchOffset > 0 || fetchBeforeUid || moreAvailable) {
    statusText = moreAvailable
      ? `Loaded ${loadedN}${ofUnread} · Load more · next ${lim} · on board ${boardN}`
      : `Loaded ${loadedN}${ofUnread} · on board ${boardN} · end of selected tabs`;
  }
  for (const btn of loadMoreButtons) {
    // Shared top bar always; foot bar only in Sender Search.
    const isFoot = btn === btnLoadNextBatchFoot;
    btn.hidden = isFoot ? !inSender : false;
    btn.disabled = !canLoad;
    btn.setAttribute("aria-busy", busy ? "true" : "false");
    btn.classList.toggle("is-busy", busy);
    btn.classList.toggle("is-exhausted", exhausted);
    btn.title = title;
    btn.textContent = label;
  }
  if (senderBatchStatus) {
    senderBatchStatus.hidden = false;
    senderBatchStatus.textContent = statusText;
  }
  if (senderBatchStatusFoot) {
    senderBatchStatusFoot.hidden = !inSender;
    senderBatchStatusFoot.textContent = statusText;
  }
  if (inboxBatchBar) {
    inboxBatchBar.hidden = false;
  }
  if (senderBatchBarFoot) {
    senderBatchBarFoot.hidden =
      !inSender || (!boardN && !fetchOffset && !fetchBeforeUid && !triageHasMore);
  }
}

function cardWhyLine(card) {
  if (Array.isArray(card.whySignals) && card.whySignals.length) {
    return card.whySignals.slice(0, 3).join(", ");
  }
  if (card.deleteReason) return card.deleteReason;
  return "";
}

function cardPreviewText(card) {
  return String(card.summary || card.snippet || "").trim();
}

function syncSenderSelectionBar(tabCards) {
  const bar = document.getElementById("sender-selection-bar");
  const countEl = document.getElementById("sender-selection-count");
  if (!bar || !countEl) return;
  const tabIds = new Set((tabCards || []).map((c) => c.messageId));
  for (const id of [...selectedMessageIds]) {
    if (!tabIds.has(id) && !(allCards || []).some((c) => c.messageId === id)) {
      selectedMessageIds.delete(id);
    }
  }
  const n = [...selectedMessageIds].filter((id) =>
    (tabCards || []).some((c) => c.messageId === id),
  ).length;
  bar.hidden = boardView !== "sender" || n === 0;
  countEl.textContent = `${n} selected`;
  const delBtn = document.getElementById("btn-sender-delete-selected");
  if (delBtn) {
    delBtn.disabled = !allowWriteActions || n === 0 || isBoardBusy();
    delBtn.textContent = `Delete selected ${n}`;
  }
  const keepBtn = document.getElementById("btn-sender-keep-selected");
  if (keepBtn) keepBtn.disabled = n === 0 || isBoardBusy();
}

function createSenderMailRow(card, groupKey, subtype) {
  const id = card.messageId;
  const checked = selectedMessageIds.has(id);
  const open = expandedMessageIds.has(id);
  const suggested = isDeleteCard(card);
  const why = cardWhyLine(card);
  const preview = cardPreviewText(card);
  const conf =
    typeof card.deleteConfidence === "number"
      ? ` · ${Math.round(card.deleteConfidence * 100)}%`
      : "";
  return `<div class="sender-mail" data-message-id="${escapeHtml(id)}" data-group-key="${escapeHtml(
    groupKey,
  )}" data-subtype="${escapeHtml(subtype)}">
    <div class="sender-mail-row">
      <label class="sender-check-label" title="Select for delete/keep">
        <input type="checkbox" class="sender-mail-check" data-mail-check ${
          checked ? "checked" : ""
        } />
      </label>
      <button type="button" class="sender-mail-toggle" data-mail-expand aria-expanded="${
        open ? "true" : "false"
      }">
        <span class="sender-group-chevron" aria-hidden="true">${
          open ? "▾" : "▸"
        }</span>
        <span class="sender-mail-subject">${escapeHtml(
          card.subject || "(no subject)",
        )}</span>
        ${
          suggested
            ? `<span class="badge badge-action-delete">Suggested delete</span>`
            : `<span class="badge badge-action-keep">Keep</span>`
        }
      </button>
    </div>
    <div class="sender-mail-preview" ${open ? "" : "hidden"}>
      <div class="sender-mail-from"><strong>From:</strong> ${escapeHtml(
        card.from || "",
      )}</div>
      ${
        preview
          ? `<div class="sender-mail-snippet"><strong>Preview:</strong> ${escapeHtml(
              preview,
            )}</div>`
          : ""
      }
      ${
        why
          ? `<div class="sender-mail-why"><strong>Why:</strong> ${escapeHtml(
              why,
            )}${escapeHtml(conf)}</div>`
          : `<div class="sender-mail-why muted">No why signals on this header yet.</div>`
      }
    </div>
  </div>`;
}

function createSenderGroupElement(group) {
  const el = document.createElement("div");
  el.className = group.isLowVolumeBucket
    ? "sender-group sender-group-low"
    : "sender-group";
  el.dataset.groupKey = group.key;
  const n = group.cards.length;
  const expanded = expandedGroupKeys.has(group.key);
  const boardBusy = isBoardBusy();
  const writeTip = boardBusy
    ? "Wait for triage/sort to finish before deleting"
    : allowWriteActions
      ? writeDryRun
        ? "Dry-run: simulated only"
        : "Move to Gmail Trash (recoverable)"
      : "Set ALLOW_WRITE_ACTIONS=true in .env and restart";
  const deletesDisabled = !allowWriteActions || boardBusy;
  const groupSelected = group.cards.filter((c) =>
    selectedMessageIds.has(c.messageId),
  ).length;
  const groupAllSelected = n > 0 && groupSelected === n;

  const unsubHtml =
    !group.isLowVolumeBucket && group.hasListUnsubscribe
      ? group.listUnsubscribeUrl
        ? `<button type="button" class="secondary" data-group-unsub title="${escapeHtml(
            group.listUnsubscribeUrl,
          )}">Unsubscribe</button>`
        : `<span class="badge badge-gmail badge-unsub" title="List-Unsubscribe present (no URL)">Unsub</span>`
      : "";

  const subtypeBits = group.isLowVolumeBucket
    ? `<span class="badge-subtype" title="${escapeHtml(
        group.hint || LOW_VOLUME_BUCKET_HINT,
      )}">1–2 emails each</span>`
    : group.subtypes
        .map(
          (s) =>
            `<span class="badge-subtype" title="${escapeHtml(s.subtype)}">${escapeHtml(
              s.subtype,
            )} ${s.cards.length}</span>`,
        )
        .join("");

  const expandBlocks = group.subtypes
    .map((s) => {
      const subSelected = s.cards.filter((c) =>
        selectedMessageIds.has(c.messageId),
      ).length;
      const subAll = s.cards.length > 0 && subSelected === s.cards.length;
      const subSome = subSelected > 0 && !subAll;
      const mailRows = s.cards
        .map((c) => createSenderMailRow(c, group.key, s.subtype))
        .join("");
      return `<div class="sender-subtype-block" data-subtype="${escapeHtml(
        s.subtype,
      )}">
        <div class="sender-subtype-head">
          <label class="sender-check-label" title="Select ${escapeHtml(
            s.subtype,
          )} only">
            <input type="checkbox" class="sender-subtype-check" data-subtype-check data-subtype="${escapeHtml(
              s.subtype,
            )}" ${subAll ? "checked" : ""} ${
              subSome ? "data-indeterminate=\"1\"" : ""
            } />
          </label>
          <div class="sender-subtype-label" title="${escapeHtml(
            `${s.subtype} · ${s.cards.length}`,
          )}">${escapeHtml(s.subtype)} · ${s.cards.length}</div>
          <div class="sender-subtype-actions">
            <button type="button" class="danger" data-subtype-delete data-subtype="${escapeHtml(
              s.subtype,
            )}" ${deletesDisabled ? "disabled" : ""} title="${escapeHtml(
              writeTip,
            )}">Delete ${s.cards.length}</button>
            <button type="button" class="secondary" data-subtype-keep data-subtype="${escapeHtml(
              s.subtype,
            )}" ${boardBusy ? "disabled" : ""}>Keep ${s.cards.length}</button>
          </div>
        </div>
        <div class="sender-mail-list">${mailRows}</div>
      </div>`;
    })
    .join("");

  el.innerHTML = `
    <div class="sender-group-head">
      <div class="sender-group-title-row" data-group-expand role="button" tabindex="0" aria-expanded="${
        expanded ? "true" : "false"
      }">
        <label class="sender-check-label" data-stop-expand title="Select all in this brand">
          <input type="checkbox" class="sender-group-check" data-group-check ${
            groupAllSelected ? "checked" : ""
          } ${
            groupSelected > 0 && !groupAllSelected
              ? "data-indeterminate=\"1\""
              : ""
          } />
        </label>
        <span class="sender-group-chevron" aria-hidden="true">${
          expanded ? "▾" : "▸"
        }</span>
        <span class="sender-group-title" title="${escapeHtml(
          group.isLowVolumeBucket
            ? group.hint || LOW_VOLUME_BUCKET_HINT
            : group.displayName,
        )}">${escapeHtml(group.displayName)}</span>
        <span class="sender-group-meta">
          <span class="badge-count">${n} email${n === 1 ? "" : "s"}</span>
          ${subtypeBits}
          ${
            group.deleteCount
              ? `<span class="badge badge-action-delete">${group.deleteCount} suggested delete</span>`
              : ""
          }
        </span>
      </div>
      <div class="sender-group-actions">
        <button type="button" class="danger" data-group-delete ${
          deletesDisabled ? "disabled" : ""
        } title="${escapeHtml(writeTip)}">Delete all ${n}</button>
        ${unsubHtml}
        <button type="button" class="secondary" data-group-keep ${
          boardBusy ? "disabled" : ""
        }>Keep all</button>
        ${
          group.isLowVolumeBucket
            ? ""
            : `<button type="button" class="thumb-btn" data-group-vote="up" title="Train: keep this sender">Thumbs up</button>
        <button type="button" class="thumb-btn" data-group-vote="down" title="Train: prefer delete for this sender">Thumbs down</button>`
        }
      </div>
    </div>
    <div class="sender-group-expand" ${expanded ? "" : "hidden"}>${
      expanded ? expandBlocks : ""
    }</div>
  `;

  el.querySelectorAll("input[data-indeterminate='1']").forEach((inp) => {
    inp.indeterminate = true;
  });
  return el;
}

function renderSenderBoard(tabCards) {
  if (!senderGroupList) return;
  const liveIds = new Set(tabCards.map((c) => c.messageId));
  for (const id of [...selectedMessageIds]) {
    if (!liveIds.has(id)) selectedMessageIds.delete(id);
  }
  for (const id of [...expandedMessageIds]) {
    if (!liveIds.has(id)) expandedMessageIds.delete(id);
  }
  const groups = rollupCardsBySender(tabCards);
  senderGroupList.textContent = "";
  const fetchLim = currentFetchLimitLabel();
  const featured = groups.filter((g) => !g.isLowVolumeBucket).length;
  const tabLabel = formatTabList(visibleBoardTabs());
  if (senderGroupSummary) {
    senderGroupSummary.hidden = false;
    senderGroupSummary.textContent = groups.length
      ? `${featured} cleanup brand${featured === 1 ? "" : "s"} · ${
          tabCards.length
        } email${tabCards.length === 1 ? "" : "s"} in ${tabLabel} · batch ${fetchLim}`
      : `No emails in ${tabLabel} · batch ${fetchLim}`;
  }
  syncLoadNextButton();
  syncSenderSelectionBar(tabCards);
  if (!groups.length) {
    const empty = document.createElement("div");
    empty.className = "empty-column";
    empty.textContent = `No emails in ${tabLabel} — Triage with Limit ${fetchLim} (headers only for Sender Search)`;
    senderGroupList.appendChild(empty);
    return;
  }
  for (const g of groups) {
    senderGroupList.appendChild(createSenderGroupElement(g));
  }
}

function renderBoard(cards) {
  allCards = filterRemovedCards(Array.isArray(cards) ? cards : []);
  updateTabCounts(allCards);
  syncBoardViewUi();

  const tabCards = cardsForVisibleTabs(allCards);

  if (boardView === "sender") {
    renderSenderBoard(tabCards);
    updateDeleteAllButton();
    syncWriteUi();
    return;
  }

  if (senderGroupSummary) senderGroupSummary.hidden = true;

  const keepCol = document.getElementById("col-Keep");
  const delCol = document.getElementById("col-Delete");
  if (keepCol) keepCol.textContent = "";
  if (delCol) delCol.textContent = "";

  for (const card of tabCards) {
    const col = isDeleteCard(card) ? delCol : keepCol;
    if (!col) continue;
    col.appendChild(createCardElement(card));
  }
  ensureEmptyPlaceholders(["col-Keep", "col-Delete"]);
  updateDeleteAllButton();
  syncWriteUi();
}

const boardEl = document.getElementById("layout");
boardEl.addEventListener("change", async (e) => {
  const target = e.target;
  const cardEl = target.closest?.(".card");
  if (!cardEl) return;

  if (target.classList.contains("important-toggle")) {
    if (actionInFlight) {
      target.checked = !target.checked;
      return;
    }
    const importantBadge = cardEl.querySelector("[data-important-badge]");
    if (importantBadge) importantBadge.hidden = !target.checked;
    const payload = cardPayload(cardEl);
    actionInFlight = true;
    try {
      const result = await api("/api/feedback", {
        method: "POST",
        body: JSON.stringify({
          ...payload,
          correctedCategory: payload.originalCategory,
          correctedAction: payload.originalAction,
          important: target.checked,
          vote: "up",
        }),
      });
      if (Array.isArray(result.cards)) applyServerCards(result.cards);
      const msg = target.checked
        ? "Marked important (sender protected from Suggested delete over time)."
        : "Cleared important flag.";
      showToast(msg, "ok");
      append("system", msg);
    } catch (err) {
      target.checked = !target.checked;
      if (importantBadge) importantBadge.hidden = !target.checked;
      const msg = String(err.message || err);
      showToast(msg, "err");
      append("error", msg);
    } finally {
      endBoardAction();
    }
  }
});

function cardPayload(cardEl) {
  return {
    messageId: cardEl.dataset.messageId,
    sender: cardEl.dataset.sender,
    subject: cardEl.querySelector(".card-subject")?.textContent || "",
    originalCategory: cardEl.dataset.originalCategory,
    originalAction: cardEl.dataset.originalAction,
  };
}

function openDeleteConfirm(items) {
  if (isBoardBusy()) {
    showToast("Wait for triage/sort to finish before deleting.", "warn");
    return;
  }
  const clean = (items || []).filter((it) => isMailMessageId(it.messageId));
  if (!clean.length) {
    showToast(
      "No valid message IDs to delete (group keys are not emails).",
      "err",
    );
    return;
  }
  pendingDeleteItems = clean;
  deleteConfirmSummary.textContent = writeDryRun
    ? `Dry-run: simulate moving ${clean.length} email${
        clean.length === 1 ? "" : "s"
      } to Trash? (no IMAP change)`
    : `Move ${clean.length} email${
        clean.length === 1 ? "" : "s"
      } to Trash?`;
  deleteConfirmList.innerHTML = clean
    .slice(0, 40)
    .map(
      (it) =>
        `<li><strong>${escapeHtml(it.sender)}</strong> — ${escapeHtml(it.subject || "(no subject)")}</li>`,
    )
    .join("");
  if (clean.length > 40) {
    deleteConfirmList.innerHTML += `<li>…and ${clean.length - 40} more</li>`;
  }
  const hint = deleteConfirm.querySelector(".hint");
  if (hint) {
    hint.textContent = writeDryRun
      ? "WRITE_DRY_RUN is on — cards leave the board, but Gmail is not changed."
      : "Moves to Gmail Trash (recoverable ~30 days). Never permanently expunges.";
  }
  const goBtn = document.getElementById("delete-confirm-go");
  const cancelBtn = document.getElementById("delete-confirm-cancel");
  if (goBtn) goBtn.disabled = false;
  if (cancelBtn) cancelBtn.disabled = false;
  deleteConfirm.showModal();
}

function applyDeleteChunkToBoard(okIds, result) {
  for (const id of okIds) {
    removedMessageIds.add(id);
    selectedMessageIds.delete(id);
    expandedMessageIds.delete(id);
  }

  // Always drop okIds from the live board first so a stale server board
  // (mid-triage save not yet updated) cannot resurrect trashed cards.
  let nextCards = allCards.filter((c) => !okIds.has(c.messageId));
  if (Array.isArray(result.cards)) {
    const serverFiltered = filterRemovedCards(result.cards);
    // Prefer server persistence when no other triage work is painting;
    // never reintroduce okIds. During our own delete indicator we still
    // accept server cards (busyButtons includes the delete target).
    const serverIds = new Set(serverFiltered.map((c) => c.messageId));
    const localExtras = nextCards.filter((c) => !serverIds.has(c.messageId));
    nextCards = [...serverFiltered, ...localExtras];
  }
  applyServerCards(nextCards);
}

async function runDeletes(items) {
  if (!items.length || actionInFlight) return;
  await ackFinishedCurrentJob();
  const clean = items.filter((it) => isMailMessageId(it.messageId));
  if (!clean.length) {
    showToast(
      "No valid message IDs to delete (group keys are not emails).",
      "err",
    );
    return;
  }
  actionInFlight = true;
  deleteAllBtn.disabled = true;
  activeJobKind = "delete";
  const controller = startWorkingIndicator(deleteAllBtn, "Moving to Trash", {
    mode: "delete",
    mainLabel: "Deleting",
  });
  activeJobController = controller;
  controller.setProgress({
    stage: "Moving to Trash",
    progress: {
      phase: "delete",
      current: 0,
      total: clean.length,
      percent: 0,
      label: "Moving to Trash",
    },
  });
  try {
    const startRes = await api("/api/mail/delete-async", {
      method: "POST",
      body: JSON.stringify({ items: clean }),
    });
    const taskId = startRes.taskId;
    if (!taskId) throw new Error("Missing taskId from server.");
    await watchDeleteTask(taskId, clean.length, controller);
  } catch (err) {
    actionInFlight = false;
    activeJobKind = null;
    activeJobController = null;
    controller.stop();
    const msg = String(err.message || err);
    showToast(msg, "err");
    append("error", msg);
    updateDeleteAllButton();
  }
}

boardEl.addEventListener("click", async (e) => {
  const keepBtn = e.target.closest?.("[data-keep-btn]");
  if (keepBtn) {
    if (actionInFlight) return;
    const cardEl = keepBtn.closest(".card");
    if (!cardEl) return;
    const payload = cardPayload(cardEl);
    actionInFlight = true;
    keepBtn.disabled = true;
    try {
      const result = await api("/api/mail/keep", {
        method: "POST",
        body: JSON.stringify(payload),
      });
      // Clear busy before paint so Keep/Delete are not left stuck disabled.
      actionInFlight = false;
      if (!applyServerCards(result.cards)) {
        const mid = cardEl.dataset.messageId;
        const idx = allCards.findIndex((c) => c.messageId === mid);
        if (idx >= 0) {
          allCards[idx] = {
            ...allCards[idx],
            category: "Other",
            action: "keep",
            whySignals: ["User kept — trained as not-delete"],
          };
        }
        renderBoard(allCards);
      }
      const msg = `Kept ${payload.sender} — trained as not-delete.`;
      showToast(msg, "ok");
      append("system", msg);
    } catch (err) {
      const msg = String(err.message || err);
      showToast(msg, "err");
      append("error", msg);
    } finally {
      endBoardAction();
    }
    return;
  }

  const moveDeleteBtn = e.target.closest?.("[data-move-delete-btn]");
  if (moveDeleteBtn) {
    if (actionInFlight) return;
    const cardEl = moveDeleteBtn.closest(".card");
    if (!cardEl) return;
    const payload = cardPayload(cardEl);
    actionInFlight = true;
    moveDeleteBtn.disabled = true;
    try {
      const result = await api("/api/feedback", {
        method: "POST",
        body: JSON.stringify({
          ...payload,
          correctedCategory: "Delete",
          correctedAction: "delete",
          vote: "down",
        }),
      });
      // Clear busy before paint so Move/Delete/Keep are not left stuck disabled.
      actionInFlight = false;
      if (!applyServerCards(result.cards)) {
        const mid = cardEl.dataset.messageId;
        const idx = allCards.findIndex((c) => c.messageId === mid);
        if (idx >= 0) {
          allCards[idx] = {
            ...allCards[idx],
            category: "Delete",
            action: "delete",
            whySignals: ["User moved to Suggested delete"],
            deleteReason: "User moved to Suggested delete",
          };
        }
        renderBoard(allCards);
      }
      const msg = `Moved to Suggested delete — trained for ${payload.sender}.`;
      showToast(msg, "ok");
      append("system", msg);
    } catch (err) {
      const msg = String(err.message || err);
      showToast(msg, "err");
      append("error", msg);
    } finally {
      endBoardAction();
    }
    return;
  }

  const deleteBtn = e.target.closest?.("[data-delete-btn]");
  if (deleteBtn) {
    if (actionInFlight) return;
    if (!allowWriteActions) {
      const msg =
        "Writes disabled. Set ALLOW_WRITE_ACTIONS=true in .env and restart.";
      showToast(msg, "err");
      append("error", msg);
      return;
    }
    const cardEl = deleteBtn.closest(".card");
    if (!cardEl) return;
    openDeleteConfirm([cardPayload(cardEl)]);
    return;
  }

  const btn = e.target.closest?.(".thumb-btn");
  if (!btn) return;
  if (actionInFlight) return;

  const vote = btn.dataset.vote;
  const cardEl = btn.closest(".card");
  if (!vote || !cardEl) return;

  const importantToggle = cardEl.querySelector(".important-toggle");
  const bucket = cardEl.dataset.bucket;
  const correctedCategory =
    bucket === "delete" ? "Delete" : cardEl.dataset.originalCategory || "Other";
  const correctedAction = bucket === "delete" ? "delete" : "keep";
  const important = Boolean(importantToggle?.checked);

  actionInFlight = true;
  btn.disabled = true;
  try {
    const result = await api("/api/feedback", {
      method: "POST",
      body: JSON.stringify({
        messageId: cardEl.dataset.messageId,
        sender: cardEl.dataset.sender,
        originalCategory: cardEl.dataset.originalCategory,
        originalAction: cardEl.dataset.originalAction,
        correctedCategory,
        correctedAction,
        important,
        vote,
      }),
    });
    actionInFlight = false;
    if (Array.isArray(result.cards)) applyServerCards(result.cards);
    const msg = `Saved feedback: ${correctedCategory} / ${correctedAction}`;
    showToast(msg, "ok");
    append("system", msg);
  } catch (err) {
    const msg = String(err.message || err);
    showToast(msg, "err");
    append("error", msg);
  } finally {
    endBoardAction();
    btn.disabled = false;
  }
});

deleteAllBtn.addEventListener("click", () => {
  if (!guardSenderDelete()) return;
  const items =
    boardView === "columns"
      ? [...document.querySelectorAll("#col-Delete .card")]
          .map(cardPayload)
          .filter((it) => isMailMessageId(it.messageId))
      : cardsToDeleteItems(
          cardsForVisibleTabs(allCards).filter((c) => isDeleteCard(c)),
        );
  if (!items.length) return;
  openDeleteConfirm(items);
});

deleteConfirm.addEventListener("close", async () => {
  if (deleteConfirm.returnValue !== "confirm") {
    pendingDeleteItems = [];
    return;
  }
  const items = pendingDeleteItems;
  pendingDeleteItems = [];
  // Dialog already closed; runDeletes shows the work indicator + disables actions.
  await runDeletes(items);
});

// Prevent double-submit if the confirm button is activated twice quickly.
deleteConfirm.querySelector("form")?.addEventListener("submit", (e) => {
  const submitter = e.submitter;
  if (submitter?.value !== "confirm") return;
  if (actionInFlight || pendingDeleteItems.length === 0) {
    e.preventDefault();
    return;
  }
  const goBtn = document.getElementById("delete-confirm-go");
  const cancelBtn = document.getElementById("delete-confirm-cancel");
  if (goBtn) goBtn.disabled = true;
  if (cancelBtn) cancelBtn.disabled = true;
});

undoBtn.addEventListener("click", async () => {
  if (actionInFlight) return;
  if (!allowWriteActions) {
    const msg =
      "Writes disabled. Set ALLOW_WRITE_ACTIONS=true in .env and restart.";
    showToast(msg, "err");
    append("error", msg);
    return;
  }
  actionInFlight = true;
  undoBtn.disabled = true;
  try {
    const result = await api("/api/mail/undo", { method: "POST", body: "{}" });
    updateUndoButton(false);
    // Allow restored ids to reappear on the next triage paint.
    for (const r of result.results || []) {
      if (r?.messageId) removedMessageIds.delete(r.messageId);
    }
    if (!(result.results || []).length) removedMessageIds.clear();
    const msg = result.dryRun
      ? "Dry-run undo recorded (no IMAP restore). Re-triage to refresh."
      : "Undo complete — restored last Trash batch. Re-triage to see messages.";
    showToast(msg, result.dryRun ? "warn" : "ok");
    append("system", msg);
  } catch (err) {
    const msg = String(err.message || err);
    showToast(msg, "err");
    append("error", msg);
    updateUndoButton(true);
  } finally {
    endBoardAction();
  }
});

mailScopeSeg.addEventListener("click", (e) => {
  const btn = e.target.closest?.(".scope-btn");
  if (!btn?.dataset?.scope) return;
  selectedScope = btn.dataset.scope;
  localStorage.setItem("mailScope", selectedScope);
  syncScopeButtons();
  void refreshMailboxStats();
});

mailLookbackEl?.addEventListener("change", () => {
  if (boardView === "columns") {
    const v = String(mailLookbackEl.value ?? "").trim();
    if (v) {
      savedColumnsLookback = v;
      localStorage.setItem("mailLookbackColumns", v);
    }
  }
});

gmailTabBar.addEventListener("click", (e) => {
  const btn = e.target.closest?.(".gmail-tab");
  if (!btn?.dataset?.boardTab) return;
  const tab = btn.dataset.boardTab;
  if (boardView === "sender") {
    const on = selectedBoardTabs.includes(tab);
    if (on) {
      if (selectedBoardTabs.length <= 1) return; // keep at least one
      selectedBoardTabs = selectedBoardTabs.filter((t) => t !== tab);
    } else {
      selectedBoardTabs = GMAIL_BOARD_TABS.filter(
        (t) => selectedBoardTabs.includes(t) || t === tab,
      );
    }
    activeBoardTab = tab;
    persistSelectedBoardTabs();
  } else {
    activeBoardTab = tab;
    selectedBoardTabs = [tab];
    persistSelectedBoardTabs();
  }
  renderBoard(allCards);
  void refreshMailboxStats();
});

viewColumnsBtn?.addEventListener("click", () => setBoardView("columns"));
viewSenderBtn?.addEventListener("click", () => setBoardView("sender"));

async function keepCardsLocally(messageIds, why) {
  const idSet = new Set(messageIds);
  for (const id of idSet) {
    const idx = allCards.findIndex((c) => c.messageId === id);
    if (idx < 0) continue;
    allCards[idx] = {
      ...allCards[idx],
      category: "Other",
      action: "keep",
      whySignals: [why || "User kept — trained as not-delete"],
    };
  }
  renderBoard(allCards);
}

async function recordGroupFeedback(cards, vote, correctedCategory, correctedAction) {
  for (const card of cards) {
    try {
      await api("/api/feedback", {
        method: "POST",
        body: JSON.stringify({
          messageId: card.messageId,
          sender: card.from,
          originalCategory: card.category,
          originalAction: card.action,
          correctedCategory,
          correctedAction,
          important: Boolean(card.important),
          vote,
        }),
      });
    } catch {
      // continue other cards
    }
  }
}

async function keepSenderCards(cards, toastLabel) {
  if (!cards.length || actionInFlight) return;
  actionInFlight = true;
  try {
    let lastCards = null;
    for (const card of cards) {
      const result = await api("/api/mail/keep", {
        method: "POST",
        body: JSON.stringify({
          messageId: card.messageId,
          sender: card.from,
          subject: card.subject,
          originalCategory: card.category,
          originalAction: card.action,
        }),
      });
      if (Array.isArray(result.cards)) lastCards = result.cards;
      selectedMessageIds.delete(card.messageId);
    }
    actionInFlight = false;
    if (lastCards) applyServerCards(lastCards);
    else
      await keepCardsLocally(
        cards.map((c) => c.messageId),
        "Sender Search keep — trained as not-delete",
      );
    showToast(toastLabel, "ok");
  } catch (err) {
    showToast(String(err.message || err), "err");
  } finally {
    endBoardAction();
    if (boardView === "sender") renderBoard(allCards);
  }
}

function cardsToDeleteItems(cards) {
  return (cards || [])
    .filter((c) => isMailMessageId(c.messageId))
    .map((c) => ({
      messageId: c.messageId,
      sender: c.from,
      subject: c.subject,
    }));
}

function guardSenderDelete() {
  if (isBoardBusy()) {
    showToast("Wait for triage/sort to finish before deleting.", "warn");
    return false;
  }
  if (!allowWriteActions) {
    showToast(
      "Writes disabled. Set ALLOW_WRITE_ACTIONS=true in .env and restart.",
      "err",
    );
    return false;
  }
  return true;
}

function selectedCardsInTab(tabCards) {
  return (tabCards || []).filter((c) => selectedMessageIds.has(c.messageId));
}

boardSender?.addEventListener("change", (e) => {
  const target = e.target;
  if (!(target instanceof HTMLInputElement) || target.type !== "checkbox") {
    return;
  }
  const groupEl = target.closest?.(".sender-group");
  if (!groupEl) return;
  const groupKey = groupEl.dataset.groupKey;
  const tabCards = cardsForVisibleTabs(allCards);
  const group = rollupCardsBySender(tabCards).find((g) => g.key === groupKey);
  if (!group) return;

  if (target.matches("[data-group-check]")) {
    for (const card of group.cards) {
      if (target.checked) selectedMessageIds.add(card.messageId);
      else selectedMessageIds.delete(card.messageId);
    }
    renderBoard(allCards);
    return;
  }

  if (target.matches("[data-subtype-check]")) {
    const subtype = target.dataset.subtype;
    const sub = group.subtypes.find((s) => s.subtype === subtype);
    if (!sub) return;
    for (const card of sub.cards) {
      if (target.checked) selectedMessageIds.add(card.messageId);
      else selectedMessageIds.delete(card.messageId);
    }
    renderBoard(allCards);
    return;
  }

  if (target.matches("[data-mail-check]")) {
    const mail = target.closest?.(".sender-mail");
    const id = mail?.dataset?.messageId;
    if (!id) return;
    if (target.checked) selectedMessageIds.add(id);
    else selectedMessageIds.delete(id);
    renderBoard(allCards);
  }
});

boardSender?.addEventListener("click", async (e) => {
  // Checkboxes / labels that stop group expand.
  if (e.target.closest?.("[data-stop-expand], .sender-check-label, input[type='checkbox']")) {
    e.stopPropagation();
    // Let the change handler manage selection; don't toggle expand.
    if (e.target.closest?.("input[type='checkbox'], .sender-check-label")) {
      return;
    }
  }

  const mailExpand = e.target.closest?.("[data-mail-expand]");
  if (mailExpand) {
    e.stopPropagation();
    const mail = mailExpand.closest?.(".sender-mail");
    const id = mail?.dataset?.messageId;
    if (!id) return;
    if (expandedMessageIds.has(id)) expandedMessageIds.delete(id);
    else expandedMessageIds.add(id);
    renderBoard(allCards);
    return;
  }

  const groupEl = e.target.closest?.(".sender-group");
  if (!groupEl) return;
  const groupKey = groupEl.dataset.groupKey;
  const tabCards = cardsForVisibleTabs(allCards);
  const groups = rollupCardsBySender(tabCards);
  const group = groups.find((g) => g.key === groupKey);
  if (!group) return;

  const subtypeDelete = e.target.closest?.("[data-subtype-delete]");
  if (subtypeDelete) {
    if (!guardSenderDelete()) return;
    const subtype = subtypeDelete.dataset.subtype;
    const sub = group.subtypes.find((s) => s.subtype === subtype);
    if (!sub?.cards?.length) return;
    openDeleteConfirm(cardsToDeleteItems(sub.cards));
    return;
  }

  const subtypeKeep = e.target.closest?.("[data-subtype-keep]");
  if (subtypeKeep) {
    if (isBoardBusy()) {
      showToast("Wait for triage/sort to finish before keeping.", "warn");
      return;
    }
    const subtype = subtypeKeep.dataset.subtype;
    const sub = group.subtypes.find((s) => s.subtype === subtype);
    if (!sub?.cards?.length) return;
    await keepSenderCards(
      sub.cards,
      `Kept ${sub.cards.length} ${subtype} from ${group.displayName}.`,
    );
    return;
  }

  if (e.target.closest?.("[data-group-expand]")) {
    if (expandedGroupKeys.has(groupKey)) expandedGroupKeys.delete(groupKey);
    else expandedGroupKeys.add(groupKey);
    renderBoard(allCards);
    return;
  }

  if (e.target.closest?.("[data-group-unsub]")) {
    const url = group.listUnsubscribeUrl;
    if (!url) {
      showToast("No unsubscribe URL on this group.", "warn");
      return;
    }
    try {
      await navigator.clipboard?.writeText(url);
      showToast("Unsubscribe URL copied — opening in a new tab.", "ok");
    } catch {
      showToast("Opening unsubscribe URL (copy failed).", "warn");
    }
    window.open(url, "_blank", "noopener,noreferrer");
    append("system", `Unsubscribe link (manual): ${url}`);
    return;
  }

  if (e.target.closest?.("[data-group-keep]")) {
    if (isBoardBusy()) {
      showToast("Wait for triage/sort to finish before keeping.", "warn");
      return;
    }
    await keepSenderCards(
      group.cards,
      `Kept all ${group.cards.length} from ${group.displayName}.`,
    );
    return;
  }

  if (e.target.closest?.("[data-group-delete]")) {
    if (!guardSenderDelete()) return;
    openDeleteConfirm(cardsToDeleteItems(group.cards));
    return;
  }

  const voteBtn = e.target.closest?.("[data-group-vote]");
  if (voteBtn) {
    if (actionInFlight) return;
    const vote = voteBtn.dataset.groupVote;
    actionInFlight = true;
    try {
      if (vote === "up") {
        await recordGroupFeedback(group.cards, "up", "Other", "keep");
        showToast(`Thumbs up for ${group.displayName}.`, "ok");
      } else {
        await recordGroupFeedback(group.cards, "down", "Delete", "delete");
        showToast(
          `Thumbs down — training delete preference for ${group.displayName}.`,
          "ok",
        );
      }
      actionInFlight = false;
      renderBoard(allCards);
    } catch (err) {
      showToast(String(err.message || err), "err");
    } finally {
      endBoardAction();
    }
  }
});

document
  .getElementById("btn-sender-delete-selected")
  ?.addEventListener("click", () => {
    if (!guardSenderDelete()) return;
    const tabCards = cardsForVisibleTabs(allCards);
    const cards = selectedCardsInTab(tabCards);
    if (!cards.length) return;
    openDeleteConfirm(cardsToDeleteItems(cards));
  });

document
  .getElementById("btn-sender-keep-selected")
  ?.addEventListener("click", async () => {
    if (isBoardBusy()) {
      showToast("Wait for triage/sort to finish before keeping.", "warn");
      return;
    }
    const tabCards = cardsForVisibleTabs(allCards);
    const cards = selectedCardsInTab(tabCards);
    if (!cards.length) return;
    await keepSenderCards(
      cards,
      `Kept ${cards.length} selected email${cards.length === 1 ? "" : "s"}.`,
    );
  });

document
  .getElementById("btn-sender-clear-selected")
  ?.addEventListener("click", () => {
    selectedMessageIds.clear();
    renderBoard(allCards);
  });

testGmailBtn.addEventListener("click", async () => {
  testGmailBtn.disabled = true;
  append("system", "Testing Gmail IMAP connection (read-only)…");
  try {
    const result = await api("/api/gmail/test", {
      method: "POST",
      body: "{}",
    });
    setConnStatus({ ...result, testedAt: new Date().toISOString() });
    append(
      "system",
      result.ok
        ? `Gmail OK — inbox ${result.inboxCount} message(s)${
            typeof result.inboxUnread === "number"
              ? `, ${result.inboxUnread} unread`
              : ""
          }. Trash path: ${result.trashPath || "[Gmail]/Trash"}.`
        : `Gmail connection failed (${result.errorCode || "unknown"}): ${result.error}`,
    );
    if (result.ok) void refreshMailboxStats();
  } catch (err) {
    setConnStatus({
      ok: false,
      errorCode: "unknown",
      error: String(err.message || err),
    });
    append("error", String(err.message || err));
  } finally {
    testGmailBtn.disabled = false;
  }
});

async function runTriageBatch({ accumulate }) {
  if (isBoardBusy()) {
    showToast("Wait for the current action to finish.", "warn");
    return;
  }
  const scope = readScopeOptions();
  const senderTabs =
    boardView === "sender" ? [...visibleBoardTabs()] : null;
  if (senderTabs?.length) {
    activeBoardTab = senderTabs[0];
    selectedBoardTabs = senderTabs;
    persistSelectedBoardTabs();
    if (senderTabs.length === 1) {
      const map = {
        Primary: "primary",
        Promotions: "promotions",
        Social: "social",
        Updates: "updates",
        Forums: "forums",
      };
      scope.scope = map[senderTabs[0]] || "primary";
    } else {
      scope.scope = "all";
    }
  } else if (!accumulate && scope.scope !== "all") {
    const map = {
      primary: "Primary",
      promotions: "Promotions",
      social: "Social",
      updates: "Updates",
      forums: "Forums",
    };
    activeBoardTab = map[scope.scope] || "Primary";
    selectedBoardTabs = [activeBoardTab];
    persistSelectedBoardTabs();
  }
  const excludeMessageIds = accumulate
    ? allCards.map((c) => c.messageId).filter(isMailMessageId)
    : [];
  // Exclude-board fill prefers new arrivals; beforeUid is a fallback cursor.
  const offset =
    accumulate && !fetchBeforeUid && !excludeMessageIds.length
      ? fetchOffset
      : 0;
  const beforeUid =
    accumulate && !excludeMessageIds.length && fetchBeforeUid
      ? fetchBeforeUid
      : undefined;
  if (!accumulate) {
    fetchOffset = 0;
    fetchBeforeUid = null;
    triageHasMore = false;
  }
  const body = {
    ...scope,
    offset,
    accumulate: Boolean(accumulate),
    ...(beforeUid ? { beforeUid } : {}),
    ...(excludeMessageIds.length
      ? { excludeMessageIds }
      : {}),
    ...(senderTabs?.length ? { tabs: senderTabs } : {}),
  };
  const tabLabel = senderTabs?.length
    ? formatTabList(senderTabs)
    : scope.scope;
  const lookbackBit =
    scope.lookbackDays != null && scope.lookbackDays > 0
      ? `first window ${scope.lookbackDays}d`
      : "all-time";
  append(
    "system",
    accumulate
      ? `Loading next ${scope.limit} emails · (${
          excludeMessageIds.length
            ? `skip ${excludeMessageIds.length} on board`
            : beforeUid
              ? `before UID ${beforeUid}`
              : `offset ${offset}`
        }${senderTabs?.length ? `, ${tabLabel}` : ""})…`
      : senderTabs?.length
        ? `Cleanup: ${tabLabel} (${lookbackBit}, ${scope.limit} emails/tab)…`
        : scope.scope === "all"
          ? `Cleanup: all Gmail tabs (${lookbackBit}, limited per tab)…`
          : `Cleanup: Gmail ${scope.scope} (${lookbackBit}, ${scope.limit} emails)…`,
  );
  await runAsyncTask({
    button: accumulate && btnLoadNextBatch ? btnLoadNextBatch : triageBtn,
    startPath: "/api/triage-async",
    startBody: body,
    onSuccess: (result) => {
      applyBoardFromResult(result);
      const n = Array.isArray(result.cards)
        ? result.cards.length
        : allCards.length;
      const batch = result.batchFetched ?? n;
      // Prefer cumulative nextOffset / fetchedCount over this-batch size.
      const loaded = Math.max(
        Number(result.nextOffset) || 0,
        Number(result.fetchedCount) || 0,
        n,
        fetchOffset,
      );
      const unreadEst = unreadEstimateForCopy();
      const ofUnread = unreadEst != null ? ` of ~${unreadEst} unread` : "";
      const counts = result.tabCounts
        ? Object.entries(result.tabCounts)
            .map(([k, v]) => `${k}:${v}`)
            .join(" · ")
        : "";
      const more =
        result.hasMore ||
        statsSuggestMoreMail(Math.max(loaded, n));
      append(
        "agent",
        `${result.headline || "Triage complete"}\n${
          accumulate ? "Merged into board · " : ""
        }Emails ${batch}/${scope.limit} · on board ${n} · Loaded ${loaded}${ofUnread}${
          more
            ? ` · Load more · next ${scope.limit}`
            : " · no more matching UIDs in selected tabs"
        }${counts ? ` (${counts})` : ""}.`,
      );
      void refreshMailboxStats();
    },
  });
}

triageBtn.addEventListener("click", async () => {
  if (isBoardBusy()) {
    showToast("Wait for the current action to finish.", "warn");
    return;
  }
  await runTriageBatch({ accumulate: false });
});

async function onLoadMoreClick() {
  if (isBoardBusy()) {
    showToast("Wait for the current action to finish.", "warn");
    return;
  }
  const loadedN = Math.max(fetchOffset, allCards.length);
  if (!triageHasMore && !statsSuggestMoreMail(loadedN)) {
    showToast(
      "No more matching messages in the selected tabs — mailbox walk is empty.",
      "warn",
    );
    return;
  }
  if (!fetchBeforeUid) {
    const minUid = minBoardUid();
    if (minUid != null) fetchBeforeUid = minUid;
  }
  triageHasMore = true;
  await runTriageBatch({ accumulate: true });
}
for (const btn of loadMoreButtons) {
  btn.addEventListener("click", () => {
    void onLoadMoreClick();
  });
}

digestBtn.addEventListener("click", async () => {
  if (isBoardBusy()) {
    showToast("Wait for the current action to finish.", "warn");
    return;
  }
  append("system", "Running morning digest now (read-only; refreshes the board)…");
  await runAsyncTask({
    button: digestBtn,
    startPath: "/api/digest/run-async",
    startBody: {},
    onSuccess: (result) => {
      applyBoardFromResult(result);
      if (result.summary) renderDigestSummary(result.summary);
      else void loadLatestDigest();
      append(
        "digest",
        typeof result.digest === "string"
          ? result.digest.slice(0, 1200)
          : "Digest complete.",
      );
    },
  });
});

syncScopeButtons();
void tryRestoreSession();
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible") void catchUpCurrentJob();
});
window.addEventListener("pageshow", () => {
  void catchUpCurrentJob();
});
window.addEventListener("focus", () => {
  void catchUpCurrentJob();
});
