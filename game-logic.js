"use strict";

(() => {
  const difficulties = Object.freeze({
    slow: Object.freeze({ label: "Slow", targetMs: 5_000, toleranceMs: 150 }),
    medium: Object.freeze({ label: "Medium", targetMs: 10_000, toleranceMs: 75 }),
    hard: Object.freeze({ label: "Hard", targetMs: 15_000, toleranceMs: 25 })
  });

  function formatTime(milliseconds) {
    const centiseconds = Math.max(0, Math.round(milliseconds / 10));
    const seconds = Math.floor(centiseconds / 100);
    const fraction = String(centiseconds % 100).padStart(2, "0");
    return `${String(seconds).padStart(2, "0")}.${fraction}`;
  }

  function isWinner(actualMs, targetMs, toleranceMs) {
    return Math.abs(Math.round(actualMs / 10) - Math.round(targetMs / 10)) <= Math.round(toleranceMs / 10);
  }

  const gameLogic = Object.freeze({ difficulties, formatTime, isWinner });
  if (typeof module !== "undefined" && module.exports) module.exports = gameLogic;
  else globalThis.PerfectStop = gameLogic;
})();
