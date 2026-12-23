"use strict";

const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { io: connectSocket } = require("socket.io-client");
const { bootstrapAdmin, createDatabase, createGameServer, hashPassword, isWinner, roundedCentiseconds } = require("../server");

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const emit = (socket, event, payload) => new Promise((resolve) => socket.emit(event, payload, resolve));

test("millisecond results, authentication, and live host/player controls", async (t) => {
  assert.equal(roundedCentiseconds(10_004), 1000);
  assert.equal(isWinner(10_004, 10_000, 0), true);
  assert.equal(isWinner(10_006, 10_000, 0), false);

  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "perfect-stop-"));
  const dbPath = path.join(directory, "game.sqlite");
  const db = createDatabase(dbPath);
  const password = `A-secure-${crypto.randomBytes(12).toString("hex")}`;
  await bootstrapAdmin(db, password);
  const app = createGameServer({ db, dbPath, sessionSecret: crypto.randomBytes(32).toString("hex") });
  const sockets = [];
  t.after(async () => {
    sockets.forEach((socket) => socket.disconnect());
    await app.close();
    fs.rmSync(directory, { recursive: true, force: true });
  });
  await new Promise((resolve) => app.server.listen(0, "127.0.0.1", resolve));
  const address = app.server.address();
  const base = `http://127.0.0.1:${address.port}`;

  const health = await fetch(`${base}/health`);
  assert.deepEqual(await health.json(), { ok: true });
  assert.equal((await fetch(`${base}/api/admin/history`)).status, 401);
  assert.equal((await fetch(`${base}/server.js`)).status, 404);
  assert.equal((await fetch(`${base}/.env.example`)).status, 404);
  const badLogin = await fetch(`${base}/api/auth/login`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ password: "wrong-password" })
  });
  assert.equal(badLogin.status, 401);
  const login = await fetch(`${base}/api/auth/login`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ password })
  });
  assert.equal(login.status, 200);
  const cookie = login.headers.get("set-cookie").split(";")[0];
  assert.equal((await fetch(`${base}/api/admin/history`, { headers: { cookie } })).status, 200);
  const wrongCurrentPassword = await fetch(`${base}/api/auth/password`, {
    method: "POST", headers: { cookie, "content-type": "application/json" },
    body: JSON.stringify({ currentPassword: "wrong-current-password", newPassword: "Replacement-Password-123" })
  });
  assert.equal(wrongCurrentPassword.status, 401);
  const shortNewPassword = await fetch(`${base}/api/auth/password`, {
    method: "POST", headers: { cookie, "content-type": "application/json" },
    body: JSON.stringify({ currentPassword: password, newPassword: "short" })
  });
  assert.equal(shortNewPassword.status, 400);
  const replacementPassword = `Replacement-${crypto.randomBytes(12).toString("hex")}`;
  const changePassword = await fetch(`${base}/api/auth/password`, {
    method: "POST", headers: { cookie, "content-type": "application/json" },
    body: JSON.stringify({ currentPassword: password, newPassword: replacementPassword })
  });
  assert.equal(changePassword.status, 200);
  const oldPasswordLogin = await fetch(`${base}/api/auth/login`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ password })
  });
  assert.equal(oldPasswordLogin.status, 401);
  const newPasswordLogin = await fetch(`${base}/api/auth/login`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ password: replacementPassword })
  });
  assert.equal(newPasswordLogin.status, 200);
  assert.equal((await fetch(`${base}/api/admin/audit`, { headers: { cookie } }).then((response) => response.json()))
    .actions.some((entry) => entry.action === "admin_password_changed"), true);

  const player = connectSocket(base, { transports: ["websocket"], reconnection: false });
  sockets.push(player);
  await new Promise((resolve, reject) => {
    player.once("connect", resolve);
    player.once("connect_error", reject);
  });
  const initial = await fetch(`${base}/api/game/current`).then((response) => response.json());
  const gameId = initial.game.id;
  assert.equal((await emit(player, "player:join", { session_id: gameId })).ok, true);
  assert.equal((await emit(player, "admin:action", { action: "reset", session_id: gameId })).ok, false);

  const admin = connectSocket(base, { transports: ["websocket"], reconnection: false, extraHeaders: { Cookie: cookie } });
  sockets.push(admin);
  await new Promise((resolve, reject) => {
    admin.once("connect", resolve);
    admin.once("connect_error", reject);
  });
  assert.equal((await emit(admin, "admin:join", { session_id: gameId })).ok, true);
  const settings = await fetch(`${base}/api/admin/settings`, {
    method: "PUT",
    headers: { cookie, "content-type": "application/json" },
    body: JSON.stringify({ target_ms: 10_000, tolerance_ms: 0, mode: "host-assisted", controls_enabled: true })
  });
  assert.equal(settings.status, 200);
  const pendingBonus = await emit(admin, "admin:action", { action: "bonus-next", session_id: gameId, participant: "Cancel Me" });
  assert.equal(pendingBonus.game.bonus_pending, true);
  const cancelledBonus = await emit(admin, "admin:action", { action: "bonus-cancel", session_id: gameId });
  assert.equal(cancelledBonus.game.bonus_pending, false);
  const armed = await emit(admin, "admin:action", { action: "bonus-next", session_id: gameId, participant: "Sam" });
  assert.equal(armed.ok, true);
  assert.equal(armed.game.bonus_pending, true);
  const started = await emit(player, "player:start", { session_id: gameId });
  assert.equal(started.ok, true);
  assert.equal((await emit(player, "player:start", { session_id: gameId })).ok, false);
  await delay(430);

  const stopPayload = { session_id: gameId, elapsed_ms: 10_004, participant: "Not Sam" };
  const [stopA, stopB] = await Promise.all([
    emit(player, "player:stop", stopPayload),
    emit(player, "player:stop", stopPayload)
  ]);
  assert.equal([stopA, stopB].filter((reply) => reply.ok).length, 1);
  assert.equal([stopA, stopB].filter((reply) => !reply.ok).length, 1);
  const historyAfterStop = await fetch(`${base}/api/admin/history`, { headers: { cookie } }).then((response) => response.json());
  assert.equal(historyAfterStop.results.length, 1);
  assert.equal(historyAfterStop.results[0].actual_ms, 10_004);
  assert.equal(historyAfterStop.results[0].participant, "Sam");
  assert.equal(historyAfterStop.results[0].outcome, "host-awarded");

  const corrected = await emit(admin, "admin:action", {
    action: "adjust-result", session_id: gameId, official_ms: 11_000, participant: "Sam"
  });
  assert.equal(corrected.ok, true);
  const historyAfterCorrection = await fetch(`${base}/api/admin/history`, { headers: { cookie } }).then((response) => response.json());
  assert.equal(historyAfterCorrection.results[0].actual_ms, 10_004);
  assert.equal(historyAfterCorrection.results[0].official_ms, 11_000);
  assert.equal(historyAfterCorrection.results[0].adjustment_ms, 996);

  const reset = await emit(admin, "admin:action", { action: "reset", session_id: gameId });
  assert.equal(reset.ok, true);
  const remotelyStarted = await emit(admin, "admin:action", { action: "start", session_id: gameId });
  assert.equal(remotelyStarted.ok, true);
  await delay(430);
  const remotelyStopped = await emit(admin, "admin:action", { action: "stop", session_id: gameId });
  assert.equal(remotelyStopped.ok, true);
  assert.equal(remotelyStopped.game.phase, "done");
  player.disconnect();
  await new Promise((resolve, reject) => {
    player.once("connect", resolve);
    player.once("connect_error", reject);
    player.connect();
  });
  assert.equal((await emit(player, "player:join", { session_id: gameId })).game.phase, "done");
  const newSession = await fetch(`${base}/api/admin/sessions`, {
    method: "POST", headers: { cookie, "content-type": "application/json" }, body: JSON.stringify({ target_ms: 15_000, tolerance_ms: 50, mode: "fair", controls_enabled: false })
  });
  assert.equal(newSession.status, 201);
  const created = await newSession.json();
  assert.equal(created.game.target_ms, 15_000);
  assert.equal((await emit(player, "player:start", { session_id: created.game.id })).ok, false);

  const persistedDb = createDatabase(dbPath);
  assert.equal(persistedDb.prepare("SELECT COUNT(*) AS count FROM results").get().count, 2);
  assert.equal(persistedDb.prepare("SELECT COUNT(*) AS count FROM admin_audit").get().count >= 9, true);
  persistedDb.close();
});

test("password storage uses salted, one-way hashes", async () => {
  const password = "correct horse battery staple";
  const first = await hashPassword(password);
  const second = await hashPassword(password);
  assert.notEqual(first.salt, second.salt);
  assert.notEqual(first.hash, password);
  assert.notEqual(first.hash, second.hash);
});
