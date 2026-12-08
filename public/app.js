const loginSection = document.getElementById("login");
const appSection = document.getElementById("app");
const loginForm = document.getElementById("login-form");
const loginError = document.getElementById("login-error");
const statusEl = document.getElementById("status");
const logEl = document.getElementById("log");
const chatForm = document.getElementById("chat-form");
const messageInput = document.getElementById("message");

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

async function refreshStatus() {
  const s = await api("/api/status");
  statusEl.textContent =
    `Mode: ${s.mailMode} · Model: ${s.llmModel} · Digest: ${s.digestCron} (${s.timezone}) · Batch: ${s.mailBatchSize}`;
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
    await refreshStatus();
    append("system", "Unlocked. Ask for an inbox summary anytime.");
  } catch (err) {
    loginError.hidden = false;
    loginError.textContent = String(err.message || err);
  }
});

chatForm.addEventListener("submit", async (e) => {
  e.preventDefault();
  const message = messageInput.value.trim();
  if (!message) return;
  messageInput.value = "";
  append("you", message);
  try {
    const data = await api("/api/chat", {
      method: "POST",
      body: JSON.stringify({ message }),
    });
    append("agent", data.reply);
  } catch (err) {
    append("error", String(err.message || err));
  }
});

document.getElementById("btn-triage").addEventListener("click", async () => {
  append("system", "Running Gmail triage…");
  try {
    const data = await api("/api/triage", {
      method: "POST",
      body: JSON.stringify({ mailbox: "gmail" }),
    });
    append("agent", data.narrative);
  } catch (err) {
    append("error", String(err.message || err));
  }
});

document.getElementById("btn-digest").addEventListener("click", async () => {
  append("system", "Running morning digest now…");
  try {
    const data = await api("/api/digest/run", { method: "POST", body: "{}" });
    append("digest", data.digest);
  } catch (err) {
    append("error", String(err.message || err));
  }
});
