"use strict";

const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { io: connectSocket } = require("socket.io-client");
const { createDatabase, createGameServer, validateSettings } = require("../server");
const { difficulties, formatTime, isWinner } = require("../game-logic");

const emit = (socket, event, payload) => new Promise((resolve) => socket.emit(event, payload, resolve));
const postJson = (base, route, body, cookie) => fetch(`${base}${route}`, {
  method: "POST",
  headers: {
    "content-type": "application/json",
    ...(cookie ? { cookie } : {})
  },
  body: JSON.stringify(body)
});

test("difficulty levels, two-digit display, and matching win boundaries", () => {
  assert.deepEqual(
    Object.values(difficulties).map(({ targetMs, toleranceMs }) => [targetMs, toleranceMs]),
    [[5_000, 150], [10_000, 75], [15_000, 25]]
  );
  assert.equal(formatTime(999.6), "01.00");
  assert.equal(formatTime(12_345), "12.35");
  assert.equal(isWinner(10_075, 10_000, 75), true);
  assert.equal(isWinner(10_084, 10_000, 75), true);
  assert.equal(isWinner(10_085, 10_000, 75), false);
});

test("admin target validation accepts whole seconds only", () => {
  const valid = { target_ms: 15_000, tolerance_ms: 75, mode: "fair", controls_enabled: true };
  assert.equal(validateSettings(valid).target_ms, 15_000);
  assert.equal(validateSettings({ ...valid, target_ms: 15_001 }), null);
  assert.equal(validateSettings({ ...valid, target_ms: 999 }), null);
});

test("shared accounts, live winner selection, and host-awarded results", async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "perfect-stop-"));
  const dbPath = path.join(directory, "game.sqlite");
  const db = createDatabase(dbPath);
  const app = createGameServer({
    db,
    dbPath,
    sessionSecret: crypto.randomBytes(32).toString("hex")
  });
  const sockets = [];
  t.after(async () => {
    sockets.forEach((socket) => socket.disconnect());
    await app.close();
    fs.rmSync(directory, { recursive: true, force: true });
  });

  await new Promise((resolve) => app.server.listen(0, "127.0.0.1", resolve));
  const address = app.server.address();
  const base = `http://127.0.0.1:${address.port}`;

  assert.equal((await fetch(base)).status, 200);
  assert.equal((await fetch(`${base}/admin`)).status, 200);
  assert.equal((await fetch(`${base}/api/admin/history`)).status, 401);
  assert.equal((await fetch(`${base}/api/auth/me`).then((response) => response.json())).setupRequired, true);

  assert.equal((await postJson(base, "/api/auth/setup", { username: "event-admin", password: "abc" })).status, 400);
  assert.equal((await postJson(base, "/api/auth/setup", { username: "event-admin", password: "abcdef" })).status, 400);
  const adminPassword = "adm1n";
  const setup = await postJson(base, "/api/auth/setup", { username: "event-admin", password: adminPassword });
  assert.equal(setup.status, 200);
  const adminCookie = setup.headers.get("set-cookie").split(";")[0];
  assert.equal((await setup.json()).role, "admin");
  assert.equal((await fetch(`${base}/api/auth/me`, { headers: { cookie: adminCookie } }).then((response) => response.json())).setupRequired, false);

  assert.equal((await postJson(base, "/api/admin/players", {
    username: "short-pass",
    password: "abc"
  }, adminCookie)).status, 400);
  assert.equal((await postJson(base, "/api/admin/players", {
    username: "long-pass",
    password: "abcdef"
  }, adminCookie)).status, 400);
  const playerPassword = "play";
  const createdPlayer = await postJson(base, "/api/admin/players", {
    username: "sam",
    password: playerPassword
  }, adminCookie);
  assert.equal(createdPlayer.status, 201);
  const { player } = await createdPlayer.json();
  assert.equal((await postJson(base, "/api/admin/players", {
    username: "sam",
    password: playerPassword
  }, adminCookie)).status, 409);

  const playerLogin = await postJson(base, "/api/auth/login", { username: "sam", password: playerPassword });
  assert.equal(playerLogin.status, 200);
  const playerCookie = playerLogin.headers.get("set-cookie").split(";")[0];
  assert.equal((await playerLogin.json()).role, "player");
  assert.equal((await fetch(`${base}/api/admin/history`, { headers: { cookie: playerCookie } })).status, 401);

  const unauthorized = connectSocket(base, { transports: ["websocket"], reconnection: false });
  sockets.push(unauthorized);
  await new Promise((resolve, reject) => {
    unauthorized.once("connect_error", resolve);
    unauthorized.once("connect", () => reject(new Error("Unauthenticated socket connected.")));
  });

  const playerSocket = connectSocket(base, {
    transports: ["websocket"],
    reconnection: false,
    extraHeaders: { Cookie: playerCookie }
  });
  sockets.push(playerSocket);
  await new Promise((resolve, reject) => {
    playerSocket.once("connect", resolve);
    playerSocket.once("connect_error", reject);
  });
  const current = await fetch(`${base}/api/game/current`, { headers: { cookie: playerCookie } }).then((response) => response.json());
  const gameId = current.game.id;
  assert.equal((await emit(playerSocket, "player:join", { session_id: gameId })).ok, true);
  assert.equal((await emit(playerSocket, "admin:action", { action: "reset", session_id: gameId })).ok, false);

  const adminSocket = connectSocket(base, {
    transports: ["websocket"],
    reconnection: false,
    extraHeaders: { Cookie: adminCookie }
  });
  sockets.push(adminSocket);
  await new Promise((resolve, reject) => {
    adminSocket.once("connect", resolve);
    adminSocket.once("connect_error", reject);
  });
  assert.equal((await emit(adminSocket, "admin:join", { session_id: gameId })).ok, true);

  const settings = await fetch(`${base}/api/admin/settings`, {
    method: "PUT",
    headers: { cookie: adminCookie, "content-type": "application/json" },
    body: JSON.stringify({ target_ms: 15_000, tolerance_ms: 75, mode: "fair", controls_enabled: true })
  });
  assert.equal(settings.status, 200);
  const selected = await postJson(base, "/api/admin/actions", { action: "award-next", user_id: player.id }, adminCookie);
  assert.equal(selected.status, 200);
  assert.equal((await selected.json()).game.next_winner_name, "sam");

  const started = await emit(playerSocket, "player:start", { session_id: gameId });
  assert.equal(started.ok, true);
  assert.equal(started.game.target_ms, 15_000);
  assert.equal(started.game.difficulty, "medium");
  const stopped = await emit(playerSocket, "player:stop", { session_id: gameId, elapsed_ms: 12_345 });
  assert.equal(stopped.ok, true);
  assert.equal(stopped.game.host_awarded, true);
  assert.equal(stopped.game.participant, "sam");

  const history = await fetch(`${base}/api/admin/history`, { headers: { cookie: adminCookie } }).then((response) => response.json());
  assert.equal(history.results.length, 1);
  assert.equal(history.results[0].outcome, "host-awarded");
  assert.equal(history.results[0].username, "sam");

  const logout = await postJson(base, "/api/auth/logout", {}, playerCookie);
  assert.equal(logout.status, 200);
  assert.equal((await fetch(`${base}/api/game/current`, { headers: { cookie: playerCookie } })).status, 401);

  assert.equal((await postJson(base, "/api/auth/reset-admin", {
    username: "event-admin",
    password: "abc"
  })).status, 400);
  const replacementPassword = "new5";
  const recovered = await postJson(base, "/api/auth/reset-admin", {
    username: "event-admin",
    password: replacementPassword
  });
  assert.equal(recovered.status, 200);
  const recoveredCookie = recovered.headers.get("set-cookie").split(";")[0];
  assert.equal((await recovered.json()).role, "admin");
  assert.equal((await fetch(`${base}/api/admin/history`, { headers: { cookie: adminCookie } })).status, 401);
  const recoveredLogin = await postJson(base, "/api/auth/login", {
    username: "event-admin",
    password: replacementPassword
  });
  assert.equal(recoveredLogin.status, 200);
  assert.equal((await recoveredLogin.json()).role, "admin");
  assert.equal((await fetch(`${base}/api/admin/history`, { headers: { cookie: recoveredCookie } })).status, 200);
});

test("password storage uses salted, one-way hashes", async () => {
  const { hashPassword } = require("../server");
  const password = "correct horse battery staple";
  const first = await hashPassword(password);
  const second = await hashPassword(password);
  assert.notEqual(first.salt, second.salt);
  assert.notEqual(first.hash, password);
  assert.notEqual(first.hash, second.hash);
});
