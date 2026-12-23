"use strict";

(() => {
  const $ = (id) => document.getElementById(id);
  const timer = $("timer");
  const playButton = $("play");
  const resetButton = $("reset");
  let game = null;
  let socket = null;
  let startMono = null;
  let frozenMs = 0;
  let offsetMs = 0;
  let connected = false;
  let pending = false;
  let localStop = false;

  function epochNow() {
    return performance.timeOrigin + performance.now();
  }

  function formatMs(ms) {
    const centiseconds = Math.max(0, Math.round(ms / 10));
    const seconds = Math.floor(centiseconds / 100);
    return `${String(seconds).padStart(2, "0")}.${String(centiseconds % 100).padStart(2, "0")}`;
  }

  function eventMono(event) {
    const time = Number(event.timeStamp);
    return time > 1e12 ? time - performance.timeOrigin : time;
  }

  function elapsedNow() {
    if (game?.phase === "running" && startMono !== null) return Math.max(0, performance.now() - startMono);
    return frozenMs;
  }

  function setTimer(ms) {
    const [whole, fraction] = formatMs(ms).split(".");
    timer.innerHTML = `${whole}<small>.${fraction}</small>`;
    if (!game || game.phase !== "running" || localStop) return;
  }

  function displayedWin(ms, state = game) {
    if (!state) return false;
    const target = state.round_target_ms ?? state.target_ms;
    const tolerance = state.round_tolerance_ms ?? state.tolerance_ms;
    return Math.abs(Math.round(ms / 10) - Math.round(target / 10)) <= Math.round(tolerance / 10);
  }

  function render() {
    if (!game) return;
    const running = game.phase === "running";
    const done = game.phase === "done";
    const target = game.round_target_ms ?? game.target_ms;
    const tolerance = game.round_tolerance_ms ?? game.tolerance_ms;
    $("target").textContent = `${formatMs(target)}s`;
    $("rules").textContent = tolerance
      ? `Win within ±${formatMs(tolerance)}s of the target`
      : `Stop exactly on ${formatMs(target)}s`;
    $("session-code").textContent = game.code;
    playButton.textContent = running ? "STOP" : done ? "PLAY AGAIN" : "START";
    playButton.classList.toggle("stop", running);
    playButton.classList.toggle("button-stop", running);
    playButton.disabled = !connected || pending || !game.controls_enabled;
    resetButton.disabled = !connected || pending || !game.controls_enabled || (!running && !done);
    timer.className = `display${running ? " running" : ""}${done && displayedWin(game.actual_ms) ? " won" : ""}`;
    if (localStop) {
      $("result").textContent = "Saving result…";
      $("result").className = "result";
    } else if (running) {
      $("result").textContent = `Stop at ${formatMs(target)}s`;
      $("result").className = "result";
    } else if (!done) {
      $("result").textContent = game.controls_enabled ? "Ready?" : "Waiting for the host";
      $("result").className = "result";
    } else if (game.host_awarded) {
      $("result").textContent = "YOU WIN! · Host-awarded";
      $("result").className = "result win";
    } else if (displayedWin(game.official_ms ?? game.actual_ms)) {
      $("result").textContent = "YOU WIN!";
      $("result").className = "result win";
    } else {
      const actual = game.actual_ms ?? frozenMs;
      const difference = Math.abs(Math.round(actual / 10) - Math.round(target / 10)) * 10;
      $("result").textContent = `${formatMs(difference)}s ${actual > target ? "too late" : "too early"}`;
      $("result").className = "result miss";
    }
    if (!game.controls_enabled) $("screen-message").textContent = "The host has disabled player controls.";
    else if (!connected) $("screen-message").textContent = "Reconnecting… your round will resynchronize automatically.";
    else $("screen-message").textContent = "";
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
  }

  function connectToGame(id) {
    socket.emit("player:join", { session_id: id }, (reply) => {
      if (!reply?.ok) return notifyError(reply?.error || "Could not join this session.");
      applyState(reply.game);
    });
  }

  async function loadCurrentGame() {
    try {
      const response = await fetch("/api/game/current", { cache: "no-store" });
      if (!response.ok) throw new Error("Could not load the active game.");
      const { game: activeGame } = await response.json();
      if (!activeGame) throw new Error("No game session is available.");
      if (game?.id !== activeGame.id) applyState(activeGame);
      if (socket?.connected) connectToGame(activeGame.id);
    } catch (error) {
      $("screen-message").textContent = error.message;
    }
  }

  function startRound(event) {
    if (!game || pending || !connected || !game.controls_enabled) return;
    pending = true;
    render();
    if (game.phase === "running") {
      const stopAt = eventMono(event);
      const elapsedMs = Math.max(0, stopAt - startMono);
      frozenMs = elapsedMs;
      localStop = true;
      setTimer(frozenMs);
      $("result").textContent = "Saving result…";
      $("result").className = "result";
      socket.emit("player:stop", {
        session_id: game.id,
        elapsed_ms: elapsedMs,
        participant: $("participant").value.trim()
      }, (reply) => {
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
    if (game.phase === "done") frozenMs = 0;
    socket.emit("player:start", { session_id: game.id }, (reply) => {
      if (!reply?.ok) return notifyError(reply?.error || "Could not start the round.");
      applyState(reply.game);
    });
  }

  function resetRound() {
    if (!game || pending || !connected) return;
    pending = true;
    render();
    socket.emit("player:reset", { session_id: game.id }, (reply) => {
      if (!reply?.ok) return notifyError(reply?.error || "Could not reset the round.");
      applyState(reply.game);
    });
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
      if (game?.phase === "running" && !localStop) {
        startMono = game.started_at - offsetMs - performance.timeOrigin;
      }
      render();
    });
    loadCurrentGame();
    render();
  });
  socket.on("disconnect", () => {
    connected = false;
    $("connection").className = "connection offline";
    $("connection").querySelector("span").textContent = "Reconnecting";
    render();
  });
  socket.on("clock:sync", (response) => {
    socket.emit("clock:sync", { client_sent: performance.now() }, (reply) => {
      const received = performance.now();
      offsetMs = reply.server_time - (performance.timeOrigin + (reply.client_sent + received) / 2);
      if (game?.phase === "running" && !localStop) startMono = game.started_at - offsetMs - performance.timeOrigin;
    });
  });
  socket.on("game:state", (next) => {
    if (!game || next.id === game.id) applyState(next);
  });
  socket.on("game:active", (next) => {
    applyState(next);
    if (socket.connected) connectToGame(next.id);
  });
  requestAnimationFrame(function tick() {
    if (game?.phase === "running" && !localStop) setTimer(elapsedNow());
    requestAnimationFrame(tick);
  });
})();
