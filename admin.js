"use strict";

(() => {
  const $ = (id) => document.getElementById(id);
  const loginView = $("login-view");
  const dashboard = $("dashboard");
  let game = null;
  let socket = null;
  let offsetMs = 0;
  let pending = false;

  function formatMs(ms) {
    const cs = Math.max(0, Math.round(Number(ms || 0) / 10));
    return `${String(Math.floor(cs / 100)).padStart(2, "0")}.${String(cs % 100).padStart(2, "0")}`;
  }

  function message(id, text, kind = "") {
    const element = $(id);
    element.textContent = text;
    element.className = `feedback${kind ? ` ${kind}` : ""}`;
  }

  async function request(url, options = {}) {
    const response = await fetch(url, {
      ...options,
      headers: { ...(options.body ? { "Content-Type": "application/json" } : {}), ...options.headers },
      credentials: "same-origin"
    });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || `Request failed (${response.status}).`);
    return result;
  }

  function connection(online) {
    $("connection").className = `connection ${online ? "online" : "offline"}`;
    $("connection").lastChild.textContent = online ? "Connected" : "Offline";
  }

  function showDashboard() {
    loginView.classList.add("hidden");
    dashboard.classList.remove("hidden");
    if (!socket) startSocket();
  }

  function showLogin() {
    dashboard.classList.add("hidden");
    loginView.classList.remove("hidden");
    if (socket) {
      socket.disconnect();
      socket = null;
    }
  }

  function syncFields() {
    if (!game) return;
    if (document.activeElement !== $("target")) $("target").value = (game.target_ms / 1000).toFixed(2);
    if (document.activeElement !== $("tolerance")) $("tolerance").value = (game.tolerance_ms / 1000).toFixed(2);
    $("mode").value = game.mode;
    $("controls-enabled").checked = game.controls_enabled;
  }

  function render(next = game) {
    if (!next) return;
    game = next;
    const isRunning = game.phase === "running";
    const shown = isRunning ? Math.max(0, Date.now() + offsetMs - game.started_at) : game.actual_ms || 0;
    $("session-name").textContent = `Game session`;
    $("session-code").textContent = game.code;
    $("host-timer").textContent = formatMs(shown);
    $("host-target").textContent = `Target ${formatMs(game.round_target_ms ?? game.target_ms)}s`;
    $("round-status").textContent = game.phase === "running" ? "Running" : game.phase === "done" ? (game.host_awarded ? "Host-awarded win" : "Round complete") : "Ready";
    $("round-status").className = `status-pill${isRunning ? " running" : ""}`;
    $("remote-start").disabled = pending || isRunning;
    $("remote-stop").disabled = pending || !isRunning;
    $("remote-reset").disabled = pending;
    $("bonus-next").disabled = game.mode !== "host-assisted";
    $("bonus-last").disabled = game.mode !== "host-assisted" || game.phase !== "done";
    $("bonus-cancel").disabled = !game.bonus_pending;
    $("bonus-status").textContent = game.bonus_pending ? `Bonus pending${game.bonus_participant ? ` for ${game.bonus_participant}` : ""}.` : "No bonus pending.";
    if (document.activeElement !== $("result-participant")) $("result-participant").value = game.participant || "";
    syncFields();
  }

  async function loadHistory() {
    try {
      const { results } = await request("/api/admin/history");
      const body = $("history");
      body.replaceChildren();
      $("history-empty").classList.toggle("hidden", results.length > 0);
      for (const result of results) {
        const row = document.createElement("tr");
        const values = [
          result.session_code,
          result.participant,
          `${Number(result.actual_ms).toFixed(3)} ms`,
          `${Number(result.official_ms).toFixed(3)} ms${result.adjustment_ms ? ` (${result.adjustment_ms > 0 ? "+" : ""}${Number(result.adjustment_ms).toFixed(3)})` : ""}`,
          result.outcome === "host-awarded" ? "Host-awarded" : result.outcome,
          result.mode === "host-assisted" ? "Host-assisted" : "Fair",
          new Date(result.created_at).toLocaleString()
        ];
        values.forEach((value, index) => {
          const cell = document.createElement("td");
          cell.textContent = value;
          if (index === 4) cell.className = result.outcome === "loss" ? "loss-cell" : "win-cell";
          row.append(cell);
        });
        body.append(row);
      }
    } catch (error) {
      message("settings-message", error.message, "error");
    }
  }

  async function loadAudit() {
    try {
      const { actions } = await request("/api/admin/audit");
      const list = $("audit-log");
      list.replaceChildren();
      actions.forEach((entry) => {
        const item = document.createElement("li");
        item.textContent = `${new Date(entry.created_at).toLocaleString()} — ${entry.action}: ${entry.details}`;
        list.append(item);
      });
    } catch (error) {
      message("result-message", error.message, "error");
    }
  }

  function startSocket() {
    socket = io({ transports: ["websocket", "polling"], reconnection: true, reconnectionDelayMax: 5000 });
    socket.on("connect", async () => {
      connection(true);
      try {
        const { game: current } = await request("/api/admin/session");
        render(current);
        socket.emit("admin:join", { session_id: current.id }, (reply) => {
          if (!reply?.ok) message("settings-message", reply?.error || "Could not subscribe to game updates.", "error");
        });
      } catch (error) {
        if (error.message.includes("Authentication")) showLogin();
        else message("settings-message", error.message, "error");
      }
    });
    socket.on("disconnect", () => connection(false));
    socket.on("clock:sync", () => {
      socket.emit("clock:sync", { client_sent: performance.now() }, (reply) => {
        offsetMs = reply.server_time - (performance.timeOrigin + (reply.client_sent + performance.now()) / 2);
      });
    });
    socket.on("game:active", (next) => {
      render(next);
      socket.emit("admin:join", { session_id: next.id }, () => {});
      loadHistory();
    });
    socket.on("admin:update", render);
    socket.on("admin:history-changed", () => { loadHistory(); loadAudit(); });
  }

  async function action(name, extra = {}) {
    if (!game || !socket?.connected || pending) return;
    pending = true;
    render();
    socket.emit("admin:action", { action: name, session_id: game.id, ...extra }, (reply) => {
      pending = false;
      if (!reply?.ok) {
        message("result-message", reply?.error || "The action failed.", "error");
        render();
        return;
      }
      render(reply.game);
      if (["bonus-last", "host-win", "adjust-result", "stop"].includes(name)) loadHistory();
      if (name === "reset-settings") {
        message("settings-message", "Game settings reset.", "success");
        syncFields();
      }
      if (["bonus-next", "bonus-cancel", "bonus-last", "host-win"].includes(name)) {
        if (name !== "bonus-next" || !reply.game.bonus_pending) {
          message("bonus-status", name === "bonus-cancel" ? "Pending bonus cancelled." : "Host win recorded.", "success");
        }
      }
      if (name === "adjust-result") message("result-message", "Official result updated. Actual time remains unchanged.", "success");
      loadAudit();
    });
  }

  $("login-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    message("login-error", "");
    try {
      await request("/api/auth/login", { method: "POST", body: JSON.stringify({ password: $("password").value }) });
      $("password").value = "";
      showDashboard();
      const { game: current } = await request("/api/admin/session");
      render(current);
      await Promise.all([loadHistory(), loadAudit()]);
    } catch (error) {
      message("login-error", error.message, "error");
    }
  });
  $("logout").addEventListener("click", async () => {
    try {
      await request("/api/auth/logout", { method: "POST", body: "{}" });
      game = null;
      showLogin();
    } catch (error) {
      message("result-message", error.message, "error");
    }
  });
  $("password-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    const newPassword = $("new-password").value;
    if (newPassword !== $("confirm-password").value) {
      return message("password-message", "New password and confirmation do not match.", "error");
    }
    try {
      await request("/api/auth/password", {
        method: "POST",
        body: JSON.stringify({ currentPassword: $("current-password").value, newPassword })
      });
      $("password-form").reset();
      message("password-message", "Password updated successfully.", "success");
    } catch (error) {
      message("password-message", error.message, "error");
    }
  });
  $("save-settings").addEventListener("click", async () => {
    const targetSeconds = Number($("target").value);
    const toleranceSeconds = Number($("tolerance").value);
    if (!Number.isFinite(targetSeconds) || targetSeconds < 0.01 || targetSeconds > 3600 ||
        !Number.isFinite(toleranceSeconds) || toleranceSeconds < 0 || toleranceSeconds > 10) {
      return message("settings-message", "Target must be 0.01–3600 seconds and tolerance 0–10 seconds.", "error");
    }
    try {
      const { game: updated } = await request("/api/admin/settings", {
        method: "PUT",
        body: JSON.stringify({
          target_ms: Math.round(targetSeconds * 1000),
          tolerance_ms: Math.round(toleranceSeconds * 1000),
          mode: $("mode").value,
          controls_enabled: $("controls-enabled").checked
        })
      });
      render(updated);
      message("settings-message", "Settings saved. Changes apply to the next round.", "success");
      loadAudit();
    } catch (error) {
      message("settings-message", error.message, "error");
    }
  });
  document.querySelectorAll("[data-target]").forEach((button) => button.addEventListener("click", () => {
    $("target").value = button.dataset.target;
  }));
  $("remote-start").addEventListener("click", () => action("start"));
  $("remote-stop").addEventListener("click", () => action("stop"));
  $("remote-reset").addEventListener("click", () => action("reset"));
  $("new-session").addEventListener("click", async () => {
    if (!game) return;
    try {
      const { game: next } = await request("/api/admin/sessions", {
        method: "POST",
        body: JSON.stringify({
          target_ms: game.target_ms, tolerance_ms: game.tolerance_ms,
          mode: game.mode, controls_enabled: game.controls_enabled
        })
      });
      render(next);
      socket.emit("admin:join", { session_id: next.id }, () => {});
      message("settings-message", "New game session created.", "success");
      await Promise.all([loadHistory(), loadAudit()]);
    } catch (error) {
      message("settings-message", error.message, "error");
    }
  });
  $("reset-settings").addEventListener("click", () => action("reset-settings"));
  $("bonus-next").addEventListener("click", () => action("bonus-next", { participant: $("participant").value.trim() }));
  $("bonus-cancel").addEventListener("click", () => action("bonus-cancel"));
  $("bonus-last").addEventListener("click", () => action("bonus-last", { participant: $("participant").value.trim() }));
  $("adjust-result").addEventListener("click", () => {
    const official = Number($("official-time").value);
    if (!Number.isFinite(official)) return message("result-message", "Enter an official result in milliseconds.", "error");
    action("adjust-result", { official_ms: official, participant: $("result-participant").value.trim() });
  });
  $("admin-win").addEventListener("click", () => action("host-win", { participant: $("result-participant").value.trim() }));
  $("refresh-history").addEventListener("click", loadHistory);

  fetch("/api/auth/me", { credentials: "same-origin" })
    .then((response) => response.json())
    .then(async ({ authenticated }) => {
      if (!authenticated) return showLogin();
      showDashboard();
      const { game: current } = await request("/api/admin/session");
      render(current);
      await Promise.all([loadHistory(), loadAudit()]);
    })
    .catch((error) => {
      showLogin();
      message("login-error", error.message, "error");
    });

  setInterval(() => {
    if (game?.phase === "running") $("host-timer").textContent = formatMs(Date.now() + offsetMs - game.started_at);
  }, 10);
})();
