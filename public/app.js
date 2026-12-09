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
const gmailTabBar = document.getElementById("gmail-tab-bar");
const deleteConfirm = document.getElementById("delete-confirm");
const deleteConfirmSummary = document.getElementById("delete-confirm-summary");
const deleteConfirmList = document.getElementById("delete-confirm-list");

const workIndicator = document.getElementById("work-indicator");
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

let lastStatus = null;
let busyButtons = new Set();
let allowWriteActions = false;
let writeDryRun = false;
let pendingDeleteItems = [];
let allCards = [];
let activeBoardTab = localStorage.getItem("boardTab") || "Primary";
let selectedScope = localStorage.getItem("mailScope") || "primary";
let lastConn = null;
let actionInFlight = false;
const toastHost = document.getElementById("toast-host");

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

function startWorkingIndicator(targetButton, initialStage) {
  const startedAt = Date.now();
  let dots = 0;

  busyButtons.add(targetButton);
  targetButton.disabled = true;
  triageBtn.disabled = true;
  digestBtn.disabled = true;
  sendBtn.disabled = true;

  workIndicator.hidden = false;
  workIndicator.removeAttribute("hidden");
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

      const current = Number(p.current ?? 0);
      const total = Number(p.total ?? 0);
      if (total > 0) {
        workCount.textContent = `${current}/${total} emails`;
      } else if (p.phase === "fetch") {
        workCount.textContent = "Fetching…";
      } else {
        workCount.textContent = "";
      }

      if (p.etaSeconds == null) workEta.textContent = "";
      else workEta.textContent = formatEta(p.etaSeconds);

      if (Array.isArray(payload.cards)) {
        renderBoard(payload.cards);
      } else if (Array.isArray(p.cards)) {
        renderBoard(p.cards);
      }
    },
    stop() {
      clearInterval(timerInt);
      clearInterval(dotsInt);
      workIndicator.hidden = true;
      workIndicator.setAttribute("hidden", "");
      busyButtons.delete(targetButton);
      if (busyButtons.size === 0) {
        triageBtn.disabled = false;
        digestBtn.disabled = false;
        sendBtn.disabled = false;
      }
    },
  };
}

async function waitForTask(taskId, controller, onDone) {
  const pollMs = 350;
  const timeoutMs = Math.max(
    60_000,
    (lastStatus?.llmTimeoutMs ?? 180_000) * 3,
  );
  const startedAt = Date.now();

  while (true) {
    if (Date.now() - startedAt > timeoutMs) {
      throw new Error(
        `Request timed out after ${Math.floor(timeoutMs / 1000)}s. Ollama on the lab can take a few minutes.`,
      );
    }

    const t = await getJson(`/api/tasks/${encodeURIComponent(taskId)}`);
    controller.setProgress(t);

    if (t.done) {
      if (t.error) throw new Error(String(t.error));
      onDone(t.result);
      return;
    }

    await new Promise((r) => setTimeout(r, pollMs));
  }
}

function applyBoardFromResult(result) {
  if (!result) return;
  if (Array.isArray(result.cards)) {
    renderBoard(result.cards);
    const fetched =
      result.messages?.length ??
      result.fetchedCount ??
      result.cards.length;
    if (lastStatus) {
      lastStatus.fetchedCount = fetched;
      statusEl.textContent = formatStatusLine(lastStatus, fetched);
    }
  }
}

async function runAsyncTask({ button, startPath, startBody, onSuccess }) {
  const controller = startWorkingIndicator(button, "Working…");
  try {
    // Start task first (should return quickly), then poll for stages+completion.
    const startRes = await api(startPath, {
      method: "POST",
      body: JSON.stringify(startBody),
    });

    const taskId = startRes.taskId;
    if (!taskId) throw new Error("Missing taskId from server.");

    controller.setProgress({ stage: "Queued…", progress: { percent: 0, current: 0, total: 0, phase: "fetch" } });
    await waitForTask(taskId, controller, (result) => {
      applyBoardFromResult(result);
      onSuccess(result);
    });
  } catch (err) {
    append("error", String(err.message || err));
  } finally {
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
  document.querySelectorAll("[data-delete-btn], [data-keep-btn]").forEach((btn) => {
    if (btn.dataset.keepBtn != null) return;
    if (btn.dataset.deleteBtn != null) {
      btn.disabled = !allowWriteActions;
      btn.title = tip;
    }
  });
}

function updateDeleteAllButton() {
  const n = document.querySelectorAll("#col-Delete .card").length;
  deleteAllBtn.textContent = `Delete all ${n}`;
  deleteAllBtn.disabled = !allowWriteActions || n === 0;
  const keepN = document.querySelectorAll("#col-Keep .card").length;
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

function readScopeOptions() {
  const lookbackDays = Math.max(
    1,
    Math.min(365, Number(mailLookbackEl.value) || 14),
  );
  const limit = Math.max(
    1,
    Math.min(100, Number(mailFetchLimitEl.value) || 50),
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
  if (s.mailLookbackDays) mailLookbackEl.value = String(s.mailLookbackDays);
  if (s.mailFetchLimit) mailFetchLimitEl.value = String(s.mailFetchLimit);
  syncScopeButtons();
}

function setConnStatus(result) {
  lastConn = result;
  if (!result) {
    connStatusEl.textContent = lastStatus?.gmailConfigured
      ? "Gmail: configured · not tested"
      : lastStatus?.mailMode === "fixture"
        ? "Gmail: fixture mode"
        : "Gmail: not configured";
    connStatusEl.className = "conn-status";
    return;
  }
  if (result.ok) {
    connStatusEl.textContent = `Gmail: connected · inbox ${result.inboxCount ?? "?"}`;
    connStatusEl.className = "conn-status ok";
  } else {
    connStatusEl.textContent = `Gmail: ${result.errorCode || "error"} — ${
      result.error || "failed"
    }`;
    connStatusEl.className = "conn-status bad";
  }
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
  testGmailBtn.disabled = false;
  testGmailBtn.title =
    s.mailMode === "fixture"
      ? "Fixture mode: simulated connection test"
      : s.gmailConfigured
        ? "IMAP read-only login check"
        : "Set GMAIL_USER and GMAIL_APP_PASSWORD in .env first";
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
    renderBoard(cards);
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

loginForm.addEventListener("submit", async (e) => {
  e.preventDefault();
  loginError.hidden = true;
  try {
    await api("/api/login", {
      method: "POST",
      body: JSON.stringify({ token: document.getElementById("token").value }),
    });
    loginSection.hidden = true;
    appSection.hidden = false;
    workIndicator.hidden = true;
    setChatOpen(false);
    await refreshStatus();
    await loadPersistedBoard();
    await loadLatestDigest();
    append("system", "Unlocked. Use Test Gmail, Triage (Primary by default), or Digest. Cards fill the board; Latest digest shows below the toolbar.");
  } catch (err) {
    loginError.hidden = false;
    loginError.textContent = String(err.message || err);
  }
});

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

  const writeTip = allowWriteActions
    ? writeDryRun
      ? "Dry-run: simulated only"
      : "Move to Gmail Trash (recoverable)"
    : "Set ALLOW_WRITE_ACTIONS=true in .env and restart";

  const deleteActions = isDeleteCard(card)
    ? `<div class="card-delete-actions">
        <button type="button" class="danger" data-delete-btn ${
          allowWriteActions ? "" : "disabled"
        } title="${escapeHtml(writeTip)}">Delete</button>
        <button type="button" class="secondary" data-keep-btn>Keep</button>
      </div>`
    : `<div class="card-delete-actions">
        <button type="button" class="secondary" data-move-delete-btn title="Move to Suggested delete for training">Move to delete</button>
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
  for (const btn of gmailTabBar.querySelectorAll(".gmail-tab")) {
    btn.classList.toggle("active", btn.dataset.boardTab === activeBoardTab);
  }
}

function renderBoard(cards) {
  allCards = Array.isArray(cards) ? cards : [];
  updateTabCounts(allCards);

  const tabCards = allCards.filter(
    (c) => (c.gmailTab || "Primary") === activeBoardTab,
  );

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
      actionInFlight = false;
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
  pendingDeleteItems = items;
  deleteConfirmSummary.textContent = writeDryRun
    ? `Dry-run: simulate moving ${items.length} email${
        items.length === 1 ? "" : "s"
      } to Trash? (no IMAP change)`
    : `Move ${items.length} email${
        items.length === 1 ? "" : "s"
      } to Trash?`;
  deleteConfirmList.innerHTML = items
    .slice(0, 40)
    .map(
      (it) =>
        `<li><strong>${escapeHtml(it.sender)}</strong> — ${escapeHtml(it.subject || "(no subject)")}</li>`,
    )
    .join("");
  if (items.length > 40) {
    deleteConfirmList.innerHTML += `<li>…and ${items.length - 40} more</li>`;
  }
  const hint = deleteConfirm.querySelector(".hint");
  if (hint) {
    hint.textContent = writeDryRun
      ? "WRITE_DRY_RUN is on — cards leave the board, but Gmail is not changed."
      : "Moves to Gmail Trash (recoverable ~30 days). Never permanently expunges.";
  }
  deleteConfirm.showModal();
}

async function runDeletes(items) {
  if (!items.length || actionInFlight) return;
  actionInFlight = true;
  deleteAllBtn.disabled = true;
  try {
    const result = await api("/api/mail/delete", {
      method: "POST",
      body: JSON.stringify({ items }),
    });
    const okIds = new Set(
      (result.removedIds ||
        (result.results || []).filter((r) => r.ok).map((r) => r.messageId)),
    );
    const failed = (result.results || []).filter((r) => !r.ok);

    if (Array.isArray(result.cards)) {
      applyServerCards(result.cards);
    } else {
      allCards = allCards.filter((c) => !okIds.has(c.messageId));
      renderBoard(allCards);
    }

    updateUndoButton(Boolean(result.undoneAvailable));
    const msg = result.dryRun
      ? `Dry-run: simulated trash for ${okIds.size} message(s) — Gmail unchanged.`
      : `Moved ${okIds.size} message(s) to Trash (recoverable ~30 days).`;
    showToast(msg, result.dryRun ? "warn" : "ok");
    append("system", msg);
    if (failed.length) {
      const failMsg = `${failed.length} delete(s) failed.`;
      showToast(failMsg, "err");
      append("error", failMsg);
    }
  } catch (err) {
    const msg = String(err.message || err);
    showToast(msg, "err");
    append("error", msg);
  } finally {
    actionInFlight = false;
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
      actionInFlight = false;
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
      actionInFlight = false;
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
    if (Array.isArray(result.cards)) applyServerCards(result.cards);
    const msg = `Saved feedback: ${correctedCategory} / ${correctedAction}`;
    showToast(msg, "ok");
    append("system", msg);
  } catch (err) {
    const msg = String(err.message || err);
    showToast(msg, "err");
    append("error", msg);
  } finally {
    actionInFlight = false;
    btn.disabled = false;
  }
});

deleteAllBtn.addEventListener("click", () => {
  if (actionInFlight) return;
  if (!allowWriteActions) {
    const msg =
      "Writes disabled. Set ALLOW_WRITE_ACTIONS=true in .env and restart.";
    showToast(msg, "err");
    append("error", msg);
    return;
  }
  const items = [...document.querySelectorAll("#col-Delete .card")].map(cardPayload);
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
  await runDeletes(items);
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
    actionInFlight = false;
  }
});

mailScopeSeg.addEventListener("click", (e) => {
  const btn = e.target.closest?.(".scope-btn");
  if (!btn?.dataset?.scope) return;
  selectedScope = btn.dataset.scope;
  localStorage.setItem("mailScope", selectedScope);
  syncScopeButtons();
});

gmailTabBar.addEventListener("click", (e) => {
  const btn = e.target.closest?.(".gmail-tab");
  if (!btn?.dataset?.boardTab) return;
  activeBoardTab = btn.dataset.boardTab;
  localStorage.setItem("boardTab", activeBoardTab);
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
        ? `Gmail OK — inbox has ${result.inboxCount} message(s). Trash path: ${result.trashPath || "[Gmail]/Trash"}.`
        : `Gmail connection failed (${result.errorCode || "unknown"}): ${result.error}`,
    );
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

triageBtn.addEventListener("click", async () => {
  const scope = readScopeOptions();
  // Align the visible board tab with the triage scope (All stays on current tab).
  if (scope.scope !== "all") {
    const map = {
      primary: "Primary",
      promotions: "Promotions",
      social: "Social",
      updates: "Updates",
      forums: "Forums",
    };
    activeBoardTab = map[scope.scope] || "Primary";
    localStorage.setItem("boardTab", activeBoardTab);
  }
  append(
    "system",
    scope.scope === "all"
      ? `Scanning all Gmail tabs (last ${scope.lookbackDays}d, limited per tab)…`
      : `Triaging Gmail ${scope.scope} (last ${scope.lookbackDays}d, limit ${scope.limit})…`,
  );
  await runAsyncTask({
    button: triageBtn,
    startPath: "/api/triage-async",
    startBody: scope,
    onSuccess: (result) => {
      applyBoardFromResult(result);
      const n = Array.isArray(result.cards) ? result.cards.length : 0;
      const counts = result.tabCounts
        ? Object.entries(result.tabCounts)
            .map(([k, v]) => `${k}:${v}`)
            .join(" · ")
        : "";
      append(
        "agent",
        `${result.headline || "Triage complete"}\nBoard updated with ${n} card${n === 1 ? "" : "s"}${
          counts ? ` (${counts})` : ""
        }. Use the Gmail tab bar to switch buckets.`,
      );
    },
  });
});

digestBtn.addEventListener("click", async () => {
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
