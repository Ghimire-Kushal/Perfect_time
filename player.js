"use strict";

(() => {
  const $ = (id) => document.getElementById(id);
  const timer = $("timer");
  const playButton = $("play");
  const resetButton = $("reset");
  const { formatTime, isWinner } = window.PerfectStop;
  let game = null;
  let socket = null;
  let startMono = null;
  let frozenMs = 0;
  let offsetMs = 0;
  let connected = false;
  let pending = false;
  let localStop = false;
  let userId = null;
  let canPlay = false;

  function eventMono(event) {
    const time = Number(event.timeStamp);
    if (!Number.isFinite(time) || time < 0) return performance.now();
    return time > 1e12 ? time - performance.timeOrigin : time;
  }

  function elapsedNow() {
    if (game?.phase === "running" && startMono !== null) return Math.max(0, performance.now() - startMono);
    return frozenMs;
  }

  function setTimer(milliseconds) {
    const [whole, fraction] = formatTime(milliseconds).split(".");
    timer.innerHTML = `${whole}<small>.${fraction}</small>`;
  }

  function displayedWin(milliseconds, state = game) {
    if (!state) return false;
    return isWinner(milliseconds, state.round_target_ms ?? state.target_ms, state.round_tolerance_ms ?? state.tolerance_ms);
  }

  function render() {
    if (!game) return;
    const running = game.phase === "running";
    const done = game.phase === "done";
    const target = game.round_target_ms ?? game.target_ms;
    const tolerance = game.round_tolerance_ms ?? game.tolerance_ms;

    $("target").textContent = `${formatTime(target)}s`;
    $("rules").textContent = `${game.difficulty} · win within ±${formatTime(tolerance)}s`;
    $("session-code").textContent = game.code;
    $("next-winner-notice").textContent = game.next_winner_name
      ? `Host-selected next winner: ${game.next_winner_name} · Host-awarded`
      : "";
    playButton.textContent = running ? "STOP" : done ? "PLAY AGAIN" : "START";
    playButton.classList.toggle("stop", running);
    playButton.classList.toggle("button-stop", running);
    playButton.disabled = !canPlay || !connected || pending || !game.controls_enabled ||
      Boolean(game.next_winner_user_id && game.next_winner_user_id !== userId) ||
      Boolean(game.round_player_user_id && game.round_player_user_id !== userId);
    resetButton.disabled = !canPlay || !connected || pending || !game.controls_enabled || (!running && !done);
    timer.className = `display${running ? " running" : ""}${done && (game.host_awarded || displayedWin(game.official_ms ?? game.actual_ms)) ? " won" : ""}`;

    if (localStop) {
      $("result").textContent = "Saving result…";
      $("result").className = "result";
    } else if (running) {
      $("result").textContent = `Stop at ${formatTime(target)}s`;
      $("result").className = "result";
    } else if (!done) {
      $("result").textContent = game.controls_enabled ? "Ready?" : "Waiting for the host";
      $("result").className = "result";
    } else if (game.host_awarded) {
      $("result").textContent = game.participant === $("player-name").textContent
        ? "YOU WIN! · Host-awarded"
        : `${game.participant} · Host-awarded win`;
      $("result").className = "result win";
    } else if (displayedWin(game.official_ms ?? game.actual_ms)) {
      $("result").textContent = game.participant === $("player-name").textContent
        ? "YOU WIN!"
        : `${game.participant} hit the target!`;
      $("result").className = "result win";
    } else {
      const actual = game.actual_ms ?? frozenMs;
      const difference = Math.abs(Math.round(actual) - Math.round(target));
      $("result").textContent = `${formatTime(difference)}s ${actual > target ? "too late" : "too early"}`;
      $("result").className = "result miss";
    }

    if (!game.controls_enabled) $("screen-message").textContent = "The host has disabled player controls.";
    else if (!connected) $("screen-message").textContent = "Connecting to the live game…";
    else if (game.next_winner_user_id && game.next_winner_user_id !== userId) {
      $("screen-message").textContent = `The host selected ${game.next_winner_name} for the next round.`;
    } else if (game.round_player_user_id && game.round_player_user_id !== userId) {
      $("screen-message").textContent = "This round is being played by another player.";
    } else $("screen-message").textContent = "";
    setTimer(running && !localStop ? elapsedNow() : (done ? game.actual_ms : frozenMs));
  }

  function applyState(next) {
    if (!next || (game && next.id !== game.id)) {
      game = null;
      startMono = null;
      frozenMs = 0;
      localStop = false;
    }
    game = next;
    if (next.phase === "running") {
      if (startMono === null || !localStop) {
        startMono = next.started_at - offsetMs - performance.timeOrigin;
        frozenMs = 0;
      }
    } else if (next.phase === "done") {
      if (!localStop) frozenMs = next.actual_ms ?? 0;
      startMono = null;
      localStop = false;
    } else {
      startMono = null;
      frozenMs = 0;
      localStop = false;
    }
    pending = false;
    render();
  }

  function notifyError(message) {
    $("screen-message").textContent = message;
    pending = false;
    render();
    $("screen-message").textContent = message;
  }

  function startRound(event) {
    if (!canPlay || !game || pending || !connected || !game.controls_enabled) return;
    pending = true;
    render();
    if (game.phase === "running") {
      const elapsedMs = Math.max(0, eventMono(event) - startMono);
      frozenMs = elapsedMs;
      localStop = true;
      setTimer(frozenMs);
      $("result").textContent = "Saving result…";
      $("result").className = "result";
      socket.emit("player:stop", { session_id: game.id, elapsed_ms: elapsedMs }, (reply) => {
        if (!reply?.ok) {
          localStop = false;
          notifyError(reply?.error || "Could not save your stopping time.");
          loadCurrentGame();
        } else {
          applyState(reply.game);
        }
      });
      return;
    }
    socket.emit("player:start", { session_id: game.id }, (reply) => {
      if (!reply?.ok) return notifyError(reply?.error || "Could not start the round.");
      applyState(reply.game);
    });
  }

  function resetRound() {
    if (!canPlay || !game || pending || !connected) return;
    pending = true;
    render();
    socket.emit("player:reset", { session_id: game.id }, (reply) => {
      if (!reply?.ok) return notifyError(reply?.error || "Could not reset the round.");
      applyState(reply.game);
    });
  }

  async function loadCurrentGame() {
    const response = await fetch("/api/game/current", { cache: "no-store" });
    if (!response.ok) throw new Error("Could not load the active game.");
    const { game: activeGame } = await response.json();
    if (!activeGame) throw new Error("No game session is available.");
    if (game?.id !== activeGame.id) applyState(activeGame);
    if (socket?.connected) {
      socket.emit("player:join", { session_id: activeGame.id }, (reply) => {
        if (!reply?.ok) notifyError(reply?.error || "Could not join this game.");
        else applyState(reply.game);
      });
    }
  }

  playButton.addEventListener("click", startRound);
  resetButton.addEventListener("click", resetRound);
  document.addEventListener("keydown", (event) => {
    if (event.code !== "Space" || event.repeat || /BUTTON|A|INPUT|SELECT|TEXTAREA/.test(document.activeElement?.tagName || "")) return;
    event.preventDefault();
    startRound(event);
  });
  $("fullscreen").addEventListener("click", async () => {
    try {
      if (document.fullscreenElement) await document.exitFullscreen();
      else await document.documentElement.requestFullscreen();
    } catch (error) {
      $("screen-message").textContent = `Full screen unavailable: ${error.message}`;
    }
  });
  $("logout").addEventListener("click", async () => {
    try {
      await fetch("/api/auth/logout", { method: "POST" });
      location.assign("/login");
    } catch (error) {
      notifyError(`Sign out failed: ${error.message}`);
    }
  });
  document.addEventListener("fullscreenchange", () => {
    $("fullscreen").textContent = document.fullscreenElement ? "Exit full screen" : "Full screen";
  });

  socket = io({ transports: ["websocket", "polling"], reconnection: true, reconnectionDelayMax: 5000 });
  socket.on("connect", () => {
    connected = true;
    $("connection").className = "connection online";
    $("connection").querySelector("span").textContent = "Connected";
    socket.emit("clock:sync", { client_sent: performance.now() }, (response) => {
      const received = performance.now();
      offsetMs = response.server_time - (performance.timeOrigin + (response.client_sent + received) / 2);
      if (game?.phase === "running" && !localStop) startMono = game.started_at - offsetMs - performance.timeOrigin;
      render();
    });
    loadCurrentGame().catch((error) => notifyError(error.message));
    render();
  });
  socket.on("disconnect", () => {
    connected = false;
    $("connection").className = "connection offline";
    $("connection").querySelector("span").textContent = "Reconnecting";
    render();
  });
  socket.on("game:state", (next) => {
    if (!game || next.id === game.id) applyState(next);
  });
  socket.on("game:active", (next) => {
    applyState(next);
    if (socket.connected) {
      socket.emit("player:join", { session_id: next.id }, (reply) => {
        if (reply?.ok) applyState(reply.game);
      });
    }
  });
  requestAnimationFrame(function tick() {
    if (game?.phase === "running" && !localStop) setTimer(elapsedNow());
    requestAnimationFrame(tick);
  });
  fetch("/api/auth/me").then((response) => response.json()).then((user) => {
    if (!["player", "admin"].includes(user.role)) return location.assign("/login");
    canPlay = user.role === "player";
    userId = user.userId;
    $("player-name").textContent = canPlay ? user.username : `${user.username} (host display)`;
    render();
  }).catch((error) => notifyError(`Could not load your account: ${error.message}`));
})();
