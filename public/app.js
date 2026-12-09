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
const bulkDeleteBtn = document.getElementById("btn-bulk-delete");
const mailLookbackEl = document.getElementById("mail-lookback");
const mailFetchLimitEl = document.getElementById("mail-fetch-limit");
const mailScopeSeg = document.getElementById("mail-scope-seg");
const connStatusEl = document.getElementById("conn-status");
const boardPrimary = document.getElementById("board-primary");
const boardBulk = document.getElementById("board-bulk");
const bulkTitle = document.getElementById("bulk-title");
const bulkSummary = document.getElementById("bulk-summary");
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

// Idle: never show the working indicator.
workIndicator.hidden = true;
chatDrawer.hidden = true;

function append(role, text) {
  logEl.textContent += `\n[${role}]\n${text}\n`;
  logEl.scrollTop = logEl.scrollHeight;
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
  const bulkN = document.querySelectorAll("#col-Bulk-Delete .card").length;
  if (bulkDeleteBtn) {
    bulkDeleteBtn.textContent = `Delete all suggested (${bulkN})`;
    bulkDeleteBtn.disabled = !allowWriteActions || bulkN === 0;
  }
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
    append("system", "Unlocked. Triage, digest, or ask chat to summarize — cards fill the board.");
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

const CARD_CATEGORY_ORDER = [
  "Personal",
  "Receipts",
  "Updates",
  "Other",
  "Delete",
];

const GMAIL_BOARD_TABS = ["Primary", "Promotions", "Social", "Updates"];

function actionLabel(action) {
  switch (action) {
    case "keep":
      return "Keep";
    case "label":
      return "Label";
    case "archive":
      return "Archive";
    case "unsubscribe":
      return "Unsubscribe";
    case "delete":
      return "Delete";
    default:
      return action;
  }
}

function categoryLabel(k) {
  if (k === "Personal") return "Important / Personal";
  if (k === "Delete") return "Suggested delete";
  if (k === "Updates") return "Updates-ish";
  if (k === "Promotions") return "Other";
  return k;
}

function normalizeCategory(cat) {
  if (cat === "Promotions") return "Other";
  if (CARD_CATEGORY_ORDER.includes(cat)) return cat;
  return "Other";
}

function actionBadgeClass(action) {
  return `badge-action-${action}`;
}

function createCardElement(card) {
  const el = document.createElement("div");
  el.className = "card";
  el.dataset.messageId = card.messageId;
  el.dataset.sender = card.from;
  el.dataset.originalCategory = card.category;
  el.dataset.originalAction = card.action;

  const importantInitial = Boolean(card.important);
  const summary = card.summary ?? "";

  const categoryOptions = CARD_CATEGORY_ORDER.map((k) => {
    const selected = k === card.category ? "selected" : "";
    return `<option value="${k}" ${selected}>${escapeHtml(categoryLabel(k))}</option>`;
  }).join("");

  const actionOptions = ["keep", "label", "archive", "unsubscribe", "delete"].map((a) => {
    const selected = a === card.action ? "selected" : "";
    return `<option value="${a}" ${selected}>${escapeHtml(actionLabel(a))}</option>`;
  }).join("");

  const conf =
    typeof card.deleteConfidence === "number"
      ? ` · ${Math.round(card.deleteConfidence * 100)}%`
      : "";
  const deleteReason = card.deleteReason
    ? `<div class="delete-reason">${escapeHtml(card.deleteReason)}${escapeHtml(conf)}</div>`
    : "";

  const gmailBits = [];
  if (card.gmailTab) gmailBits.push(card.gmailTab);
  for (const lab of card.gmailLabels || []) {
    if (!gmailBits.includes(lab)) gmailBits.push(lab);
  }
  const gmailBadges = gmailBits.length
    ? `<div class="gmail-labels">${gmailBits
        .slice(0, 3)
        .map(
          (lab) =>
            `<span class="badge badge-gmail badge-gmail-${escapeHtml(
              String(lab).toLowerCase().replace(/[^a-z0-9]+/g, "-"),
            )}">${escapeHtml(lab)}</span>`,
        )
        .join("")}${
        card.hasListUnsubscribe
          ? `<span class="badge badge-gmail badge-unsub" title="List-Unsubscribe present">Unsub</span>`
          : ""
      }${
        card.unread
          ? `<span class="badge badge-gmail badge-unread">Unread</span>`
          : ""
      }</div>`
    : card.hasListUnsubscribe || card.unread
      ? `<div class="gmail-labels">${
          card.hasListUnsubscribe
            ? `<span class="badge badge-gmail badge-unsub">Unsub</span>`
            : ""
        }${
          card.unread
            ? `<span class="badge badge-gmail badge-unread">Unread</span>`
            : ""
        }</div>`
      : "";

  const writeTip = allowWriteActions
    ? writeDryRun
      ? "Dry-run: simulated only"
      : "Move to Gmail Trash (recoverable)"
    : "Set ALLOW_WRITE_ACTIONS=true in .env and restart";

  const deleteActions =
    card.category === "Delete" || card.action === "delete"
      ? `<div class="card-delete-actions">
          <button type="button" class="danger" data-delete-btn ${allowWriteActions ? "" : "disabled"} title="${escapeHtml(writeTip)}">Delete</button>
          <button type="button" class="secondary" data-keep-btn>Keep</button>
        </div>`
      : "";

  el.innerHTML = `
    <div class="card-top">
      <div style="min-width: 0;">
        <div class="card-from">${escapeHtml(card.from)}</div>
        <div class="card-subject">${escapeHtml(card.subject)}</div>
      </div>
      <div class="badges">
        <span class="badge ${escapeHtml(actionBadgeClass(card.action))}" data-action-badge>${escapeHtml(
          actionLabel(card.action),
        )}</span>
        <span class="badge badge-important" data-important-badge ${importantInitial ? "" : "hidden"}>Important</span>
      </div>
    </div>

    ${gmailBadges}
    <div class="card-summary">${escapeHtml(summary)}</div>
    ${deleteReason}
    ${deleteActions}

    <div class="feedback">
      <div class="thumb-row">
        <button type="button" class="thumb-btn" data-vote="up">Thumbs up</button>
        <button type="button" class="thumb-btn" data-vote="down">Thumbs down</button>
      </div>
      <div class="controls-row">
        <label style="display:flex; gap:0.25rem; align-items:center;">
          Category
          <select class="category-select">
            ${categoryOptions}
          </select>
        </label>
        <label style="display:flex; gap:0.25rem; align-items:center;">
          Action
          <select class="action-select">
            ${actionOptions}
          </select>
        </label>
        <label style="display:flex; gap:0.35rem; align-items:center;">
          <input class="important-toggle" type="checkbox" ${importantInitial ? "checked" : ""} />
          Important
        </label>
      </div>
    </div>
  `;

  return el;
}

function updateCardBadges(cardEl) {
  const actionSel = cardEl.querySelector(".action-select");
  const importantToggle = cardEl.querySelector(".important-toggle");
  const actionBadge = cardEl.querySelector("[data-action-badge]");
  const importantBadge = cardEl.querySelector("[data-important-badge]");
  if (!actionSel || !actionBadge || !importantToggle || !importantBadge) return;

  const action = actionSel.value;
  actionBadge.className = `badge ${actionBadgeClass(action)}`;
  actionBadge.textContent = actionLabel(action);

  importantBadge.hidden = !importantToggle.checked;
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

  const isPrimary = activeBoardTab === "Primary";
  boardPrimary.hidden = !isPrimary;
  boardBulk.hidden = isPrimary;

  if (isPrimary) {
    for (const cat of CARD_CATEGORY_ORDER) {
      const col = document.getElementById(`col-${cat}`);
      if (col) col.textContent = "";
    }
    for (const card of tabCards) {
      const cat = normalizeCategory(card.category);
      const col = document.getElementById(`col-${cat}`);
      if (!col) continue;
      col.appendChild(createCardElement({ ...card, category: cat }));
    }
    ensureEmptyPlaceholders(CARD_CATEGORY_ORDER.map((c) => `col-${c}`));
    updateDeleteAllButton();
  } else {
    const delCol = document.getElementById("col-Bulk-Delete");
    const keepCol = document.getElementById("col-Bulk-Keep");
    if (delCol) delCol.textContent = "";
    if (keepCol) keepCol.textContent = "";
    let delN = 0;
    let keepN = 0;
    for (const card of tabCards) {
      const isDel = card.category === "Delete" || card.action === "delete";
      const col = isDel ? delCol : keepCol;
      if (!col) continue;
      if (isDel) delN += 1;
      else keepN += 1;
      col.appendChild(createCardElement(card));
    }
    bulkTitle.textContent = `${activeBoardTab} — review for bulk delete`;
    bulkSummary.textContent = `${delN} suggested · ${keepN} keep/review`;
    bulkDeleteBtn.textContent = `Delete all suggested (${delN})`;
    bulkDeleteBtn.disabled = !allowWriteActions || delN === 0;
    ensureEmptyPlaceholders(["col-Bulk-Delete", "col-Bulk-Keep"]);
    updateDeleteAllButton();
  }
  syncWriteUi();
}

const boardEl = document.getElementById("layout");
boardEl.addEventListener("change", async (e) => {
  const target = e.target;
  const cardEl = target.closest?.(".card");
  if (!cardEl) return;

  if (target.classList.contains("category-select")) {
    const newCat = target.value;
    const newCol = document.getElementById(`col-${newCat}`);
    if (newCol) newCol.appendChild(cardEl);
    cardEl.dataset.currentCategory = newCat;
    ensureEmptyPlaceholders();
  } else if (target.classList.contains("action-select") || target.classList.contains("important-toggle")) {
    updateCardBadges(cardEl);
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
  deleteConfirmSummary.textContent = `Move ${items.length} email${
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
  deleteConfirm.showModal();
}

async function runDeletes(items) {
  if (!items.length) return;
  try {
    const result = await api("/api/mail/delete", {
      method: "POST",
      body: JSON.stringify({ items }),
    });
    const okIds = new Set(
      (result.results || []).filter((r) => r.ok).map((r) => r.messageId),
    );
    for (const id of okIds) {
      document.querySelector(`.card[data-message-id="${CSS.escape(id)}"]`)?.remove();
    }
    ensureEmptyPlaceholders();
    updateDeleteAllButton();
    updateUndoButton(Boolean(result.undoneAvailable));
    append(
      "system",
      result.dryRun
        ? `Dry-run: simulated trash for ${okIds.size} message(s).`
        : `Moved ${okIds.size} message(s) to Trash (recoverable ~30 days).`,
    );
  } catch (err) {
    append("error", String(err.message || err));
  }
}

boardEl.addEventListener("click", async (e) => {
  const keepBtn = e.target.closest?.("[data-keep-btn]");
  if (keepBtn) {
    const cardEl = keepBtn.closest(".card");
    if (!cardEl) return;
    const payload = cardPayload(cardEl);
    try {
      await api("/api/mail/keep", {
        method: "POST",
        body: JSON.stringify(payload),
      });
      // Move visually to Other / keep.
      const other = document.getElementById("col-Other");
      const catSel = cardEl.querySelector(".category-select");
      const actSel = cardEl.querySelector(".action-select");
      if (catSel) catSel.value = "Other";
      if (actSel) actSel.value = "keep";
      updateCardBadges(cardEl);
      cardEl.querySelector(".card-delete-actions")?.remove();
      cardEl.querySelector(".delete-reason")?.remove();
      other?.appendChild(cardEl);
      ensureEmptyPlaceholders();
      updateDeleteAllButton();
      append("system", `Kept ${escapeHtml(payload.sender)} — trained as not-delete.`);
    } catch (err) {
      append("error", String(err.message || err));
    }
    return;
  }

  const deleteBtn = e.target.closest?.("[data-delete-btn]");
  if (deleteBtn) {
    if (!allowWriteActions) {
      append("error", "Writes disabled. Set ALLOW_WRITE_ACTIONS=true in .env and restart.");
      return;
    }
    const cardEl = deleteBtn.closest(".card");
    if (!cardEl) return;
    openDeleteConfirm([cardPayload(cardEl)]);
    return;
  }

  const btn = e.target.closest?.(".thumb-btn");
  if (!btn) return;

  const vote = btn.dataset.vote;
  const cardEl = btn.closest(".card");
  if (!vote || !cardEl) return;

  const categorySel = cardEl.querySelector(".category-select");
  const actionSel = cardEl.querySelector(".action-select");
  const importantToggle = cardEl.querySelector(".important-toggle");
  if (!categorySel || !actionSel || !importantToggle) return;

  const correctedCategory = categorySel.value;
  const correctedAction = actionSel.value;
  const important = Boolean(importantToggle.checked);

  try {
    await api("/api/feedback", {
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
    append("system", `Saved feedback: ${escapeHtml(correctedCategory)} / ${escapeHtml(correctedAction)}`);
  } catch (err) {
    append("error", String(err.message || err));
  }
});

deleteAllBtn.addEventListener("click", () => {
  if (!allowWriteActions) {
    append("error", "Writes disabled. Set ALLOW_WRITE_ACTIONS=true in .env and restart.");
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
  if (!allowWriteActions) {
    append("error", "Writes disabled. Set ALLOW_WRITE_ACTIONS=true in .env and restart.");
    return;
  }
  try {
    const result = await api("/api/mail/undo", { method: "POST", body: "{}" });
    updateUndoButton(false);
    append(
      "system",
      result.dryRun
        ? "Dry-run undo recorded (no IMAP restore)."
        : "Undo complete — restored last Trash batch to Inbox.",
    );
    // Refresh board from server so restored messages can reappear on next triage.
  } catch (err) {
    append("error", String(err.message || err));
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

bulkDeleteBtn.addEventListener("click", () => {
  if (!allowWriteActions) {
    append(
      "error",
      "Writes disabled. Set ALLOW_WRITE_ACTIONS=true in .env and restart.",
    );
    return;
  }
  const items = [...document.querySelectorAll("#col-Bulk-Delete .card")].map(
    cardPayload,
  );
  if (!items.length) return;
  openDeleteConfirm(items);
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
  append("system", "Running morning digest now…");
  await runAsyncTask({
    button: digestBtn,
    startPath: "/api/digest/run-async",
    startBody: {},
    onSuccess: (result) => {
      applyBoardFromResult(result);
      append("digest", result.digest);
    },
  });
});

syncScopeButtons();
