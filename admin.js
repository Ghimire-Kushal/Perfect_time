"use strict";

(() => {
  const $ = (id) => document.getElementById(id);
  const toleranceByDifficulty = { slow: 150, medium: 75, hard: 25 };
  const { formatTime } = window.PerfectStop;
  let game = null;
  let socket = null;
  let offsetMs = 0;
  let pending = false;
  let players = [];

  function message(id, text, kind = "") {
    const element = $(id);
    element.textContent = text;
    element.className = `feedback${kind ? ` ${kind}` : ""}`;
  }

  async function request(url, options = {}) {
    const response = await fetch(url, {
      ...options,
      headers: { ...(options.body ? { "content-type": "application/json" } : {}), ...options.headers },
      credentials: "same-origin"
    });
    const result = await response.json();
    if (response.status === 401) {
      location.assign("/login");
      throw new Error("Please sign in again.");
    }
    if (!response.ok) throw new Error(result.error || `Request failed (${response.status}).`);
    return result;
  }

  function connection(online) {
    $("connection").className = `connection ${online ? "online" : "offline"}`;
    $("connection").querySelector("span").textContent = online ? "Connected" : "Reconnecting";
  }

  function fillWinnerOptions() {
    const select = $("next-winner-player");
    const selected = game?.next_winner_user_id ? String(game.next_winner_user_id) : "";
    select.replaceChildren(new Option("Choose a player", ""));
    players.forEach((player) => select.add(new Option(player.username, String(player.id))));
    select.value = selected;
  }

  function render(next = game) {
    if (!next) return;
    game = next;
    const running = game.phase === "running";
    const done = game.phase === "done";
    const target = game.round_target_ms ?? game.target_ms;
    const shown = running ? Math.max(0, Date.now() + offsetMs - game.started_at) : game.actual_ms ?? 0;

    $("session-code").textContent = game.code;
    $("host-timer").textContent = formatTime(shown);
    $("host-target").textContent = `Target ${formatTime(target)}s · ${game.difficulty}`;
    $("round-status").textContent = running ? "Running" : done ? "Round complete" : "Ready";
    $("round-status").className = `status-pill${running ? " running" : ""}`;
    $("remote-start").disabled = pending || running;
    $("remote-stop").disabled = pending || !running;
    $("remote-reset").disabled = pending || (!running && !done);
    if (document.activeElement !== $("target")) $("target").value = String(game.target_ms / 1000);
    $("difficulty").value = game.difficulty;
    $("mode").value = game.mode;
    $("controls-enabled").checked = game.controls_enabled;
    $("current-result").textContent = done
      ? `${game.participant || "Player"} · ${game.host_awarded ? "Host-awarded win" : "Round complete"}`
      : "";
    fillWinnerOptions();
    $("award-next").disabled = pending || running || players.length === 0;
    $("cancel-next-winner").disabled = pending || running || !game.next_winner_user_id;
    $("winner-status").textContent = game.next_winner_name
      ? `Host-awarded win selected for ${game.next_winner_name}. This is visible to players.`
      : "No next winner selected.";
  }

  async function loadPlayers() {
    const { players: available } = await request("/api/admin/players");
    players = available;
    const body = $("players");
    body.replaceChildren();
    players.forEach((player) => {
      const row = document.createElement("tr");
      const username = document.createElement("td");
      username.textContent = player.username;
      const created = document.createElement("td");
      created.textContent = new Date(player.created_at).toLocaleDateString();
      row.append(username, created);
      body.append(row);
    });
    fillWinnerOptions();
    if (game) render();
  }

  async function loadHistory() {
    try {
      const { results } = await request("/api/admin/history");
      const body = $("history");
      body.replaceChildren();
      $("history-empty").classList.toggle("hidden", results.length > 0);
      results.forEach((result) => {
        const row = document.createElement("tr");
        const values = [
          result.session_code,
          result.username || result.participant,
          `${formatTime(result.actual_ms)}s`,
          `${formatTime(result.target_ms)}s`,
          result.host_awarded ? "Host-awarded" : result.outcome,
          new Date(result.created_at).toLocaleString()
        ];
        values.forEach((value, index) => {
          const cell = document.createElement("td");
          cell.textContent = value;
          if (index === 4) cell.className = result.outcome === "loss" ? "loss-cell" : "win-cell";
          row.append(cell);
        });
        body.append(row);
      });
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
      message("settings-message", error.message, "error");
    }
  }

  async function loadCurrentGame() {
    const [{ game: current }, user] = await Promise.all([
      request("/api/admin/session"),
      fetch("/api/auth/me").then((response) => response.json())
    ]);
    $("admin-name").textContent = user.username;
    render(current);
    if (socket?.connected) socket.emit("admin:join", { session_id: current.id }, () => {});
  }

  function startSocket() {
    socket = io({ transports: ["websocket", "polling"], reconnection: true, reconnectionDelayMax: 5000 });
    socket.on("connect", () => {
      connection(true);
      socket.emit("clock:sync", { client_sent: performance.now() }, (reply) => {
        const received = performance.now();
        offsetMs = reply.server_time - (performance.timeOrigin + (reply.client_sent + received) / 2);
      });
      loadCurrentGame().catch((error) => message("settings-message", error.message, "error"));
    });
    socket.on("disconnect", () => connection(false));
    socket.on("clock:sync", () => {
      socket.emit("clock:sync", { client_sent: performance.now() }, (reply) => {
        const received = performance.now();
        offsetMs = reply.server_time - (performance.timeOrigin + (reply.client_sent + received) / 2);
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

  function action(name, extra = {}) {
    if (!game || !socket?.connected || pending) return;
    pending = true;
    render();
    socket.emit("admin:action", { action: name, session_id: game.id, ...extra }, (reply) => {
      pending = false;
      if (!reply?.ok) {
        message("settings-message", reply?.error || "The action failed.", "error");
        render();
        return;
      }
      render(reply.game);
      if (["stop", "award-next", "cancel-next-winner"].includes(name)) loadHistory();
      loadAudit();
    });
  }

  $("logout").addEventListener("click", async () => {
    try {
      await request("/api/auth/logout", { method: "POST", body: "{}" });
      socket?.disconnect();
      location.assign("/login");
    } catch (error) {
      message("settings-message", error.message, "error");
    }
  });
  $("password-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    const newPassword = $("new-password").value;
    if (newPassword !== $("confirm-password").value) return message("password-message", "Passwords do not match.", "error");
    try {
      await request("/api/auth/password", {
        method: "POST",
        body: JSON.stringify({ currentPassword: $("current-password").value, newPassword })
      });
      $("password-form").reset();
      message("password-message", "Password updated.", "success");
    } catch (error) {
      message("password-message", error.message, "error");
    }
  });
  $("save-settings").addEventListener("click", async () => {
    const seconds = Number($("target").value);
    if (!Number.isInteger(seconds) || seconds < 1 || seconds > 3600) {
      return message("settings-message", "Enter a whole number of seconds between 1 and 3600.", "error");
    }
    try {
      const settings = await request("/api/admin/settings", {
        method: "PUT",
        body: JSON.stringify({
          target_ms: seconds * 1000,
          tolerance_ms: toleranceByDifficulty[$("difficulty").value],
          mode: $("mode").value,
          controls_enabled: $("controls-enabled").checked
        })
      });
      render(settings.game);
      message("settings-message", "Settings saved for the next round.", "success");
      loadAudit();
    } catch (error) {
      message("settings-message", error.message, "error");
    }
  });
  document.querySelectorAll("[data-target]").forEach((button) => {
    button.addEventListener("click", () => { $("target").value = button.dataset.target; });
  });
  $("remote-start").addEventListener("click", () => action("start"));
  $("remote-stop").addEventListener("click", () => action("stop"));
  $("remote-reset").addEventListener("click", () => action("reset"));
  $("award-next").addEventListener("click", () => {
    const userId = Number($("next-winner-player").value);
    if (!Number.isInteger(userId)) return message("winner-status", "Create and select a player account first.", "error");
    action("award-next", { user_id: userId });
  });
  $("cancel-next-winner").addEventListener("click", () => action("cancel-next-winner"));
  $("create-player-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    try {
      const { player } = await request("/api/admin/players", {
        method: "POST",
        body: JSON.stringify({
          username: $("new-player-username").value.trim(),
          password: $("new-player-password").value
        })
      });
      $("create-player-form").reset();
      message("player-message", `Created player account ${player.username}.`, "success");
      await loadPlayers();
    } catch (error) {
      message("player-message", error.message, "error");
    }
  });
  $("refresh-history").addEventListener("click", loadHistory);

  fetch("/api/auth/me")
    .then((response) => response.json())
    .then((user) => {
      if (user.role !== "admin") return location.assign("/login");
      $("admin-name").textContent = user.username;
      startSocket();
      Promise.all([loadPlayers(), loadHistory(), loadAudit()])
        .catch((error) => message("settings-message", error.message, "error"));
    })
    .catch((error) => message("settings-message", error.message, "error"));

  setInterval(() => {
    if (game?.phase === "running") $("host-timer").textContent = formatTime(Date.now() + offsetMs - game.started_at);
  }, 10);
})();
