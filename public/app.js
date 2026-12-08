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

async function refreshStatus() {
  const s = await api("/api/status");
  lastStatus = s;
  statusEl.textContent =
    `Mode: ${s.mailMode} · Model: ${s.llmModel} · Digest: ${s.digestCron} (${s.timezone}) · Batch: ${s.mailBatchSize}`;
}

async function loadPersistedBoard() {
  try {
    const board = await api("/api/board");
    if (Array.isArray(board.cards) && board.cards.length) {
      renderBoard(board.cards);
    } else {
      renderBoard([]);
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

const CARD_CATEGORY_ORDER = ["Personal", "Receipts", "Promotions", "Updates", "Other"];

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
    const label =
      k === "Personal" ? "Important / Personal" : k;
    const selected = k === card.category ? "selected" : "";
    return `<option value="${k}" ${selected}>${escapeHtml(label)}</option>`;
  }).join("");

  const actionOptions = ["keep", "label", "archive", "unsubscribe"].map((a) => {
    const selected = a === card.action ? "selected" : "";
    return `<option value="${a}" ${selected}>${escapeHtml(actionLabel(a))}</option>`;
  }).join("");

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

    <div class="card-summary">${escapeHtml(summary)}</div>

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

function ensureEmptyPlaceholders() {
  for (const cat of CARD_CATEGORY_ORDER) {
    const col = document.getElementById(`col-${cat}`);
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

function renderBoard(cards) {
  for (const cat of CARD_CATEGORY_ORDER) {
    const col = document.getElementById(`col-${cat}`);
    if (!col) continue;
    col.textContent = "";
  }

  for (const card of cards || []) {
    const col = document.getElementById(`col-${card.category}`);
    if (!col) continue;
    col.appendChild(createCardElement(card));
  }
  ensureEmptyPlaceholders();
}

const boardEl = document.getElementById("board");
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

boardEl.addEventListener("click", async (e) => {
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

triageBtn.addEventListener("click", async () => {
  append("system", "Running Gmail triage…");
  await runAsyncTask({
    button: triageBtn,
    startPath: "/api/triage-async",
    startBody: { mailbox: "gmail" },
    onSuccess: (result) => {
      applyBoardFromResult(result);
      const n = Array.isArray(result.cards) ? result.cards.length : 0;
      append(
        "agent",
        `${result.headline || "Triage complete"}\nBoard updated with ${n} email card${n === 1 ? "" : "s"}. See the columns for categories and suggested actions.`,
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
