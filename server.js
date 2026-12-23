"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { promisify } = require("node:util");
require("dotenv").config();
const express = require("express");
const session = require("express-session");
const Database = require("better-sqlite3");
const helmet = require("helmet");
const { rateLimit } = require("express-rate-limit");
const { Server } = require("socket.io");

const scrypt = promisify(crypto.scrypt);
const DEFAULT_TARGET_MS = 10_000;
const MAX_TARGET_MS = 3_600_000;
const MAX_TOLERANCE_MS = 10_000;
const SESSION_COOKIE = "perfect_stop_sid";

class SQLiteSessionStore extends session.Store {
  constructor(filePath) {
    super();
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    this.db = new Database(filePath);
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS sessions (
        sid TEXT PRIMARY KEY,
        sess TEXT NOT NULL,
        expires_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS sessions_expiry ON sessions(expires_at);
    `);
    this.getStatement = this.db.prepare("SELECT sess, expires_at FROM sessions WHERE sid = ?");
    this.setStatement = this.db.prepare("INSERT INTO sessions (sid, sess, expires_at) VALUES (?, ?, ?) ON CONFLICT(sid) DO UPDATE SET sess=excluded.sess, expires_at=excluded.expires_at");
  }

  get(sid, callback) {
    try {
      const row = this.getStatement.get(sid);
      if (!row) return callback(null, null);
      if (row.expires_at <= Date.now()) {
        this.db.prepare("DELETE FROM sessions WHERE sid = ?").run(sid);
        return callback(null, null);
      }
      callback(null, JSON.parse(row.sess));
    } catch (error) {
      callback(error);
    }
  }

  set(sid, value, callback = () => {}) {
    try {
      const expiry = value.cookie?.expires ? new Date(value.cookie.expires).getTime() :
        Date.now() + (Number(value.cookie?.maxAge) || 8 * 60 * 60 * 1000);
      this.setStatement.run(sid, JSON.stringify(value), expiry);
      this.db.prepare("DELETE FROM sessions WHERE expires_at <= ?").run(Date.now());
      callback(null);
    } catch (error) {
      callback(error);
    }
  }

  touch(sid, value, callback = () => {}) {
    try {
      const expiry = value.cookie?.expires ? new Date(value.cookie.expires).getTime() :
        Date.now() + (Number(value.cookie?.maxAge) || 8 * 60 * 60 * 1000);
      this.db.prepare("UPDATE sessions SET expires_at = ? WHERE sid = ?").run(expiry, sid);
      callback(null);
    } catch (error) {
      callback(error);
    }
  }

  destroy(sid, callback = () => {}) {
    try {
      this.db.prepare("DELETE FROM sessions WHERE sid = ?").run(sid);
      callback(null);
    } catch (error) {
      callback(error);
    }
  }

  close() {
    this.db.close();
  }
}

function roundedCentiseconds(ms) {
  return Math.round(ms / 10);
}

function isWinner(actualMs, targetMs, toleranceMs) {
  return Math.abs(roundedCentiseconds(actualMs) - roundedCentiseconds(targetMs)) <= roundedCentiseconds(toleranceMs);
}

function hashPassword(password, salt = crypto.randomBytes(16).toString("hex")) {
  return scrypt(password, salt, 64).then((key) => ({ salt, hash: key.toString("hex") }));
}

async function verifyPassword(password, credentials) {
  const candidate = await scrypt(password, credentials.salt, 64);
  const expected = Buffer.from(credentials.hash, "hex");
  return candidate.length === expected.length && crypto.timingSafeEqual(candidate, expected);
}

function validateSettings(input) {
  const targetMs = Number(input.target_ms);
  const toleranceMs = Number(input.tolerance_ms);
  if (!Number.isFinite(targetMs) || targetMs < 10 || targetMs > MAX_TARGET_MS ||
      !Number.isFinite(toleranceMs) || toleranceMs < 0 || toleranceMs > MAX_TOLERANCE_MS ||
      !["fair", "host-assisted"].includes(input.mode) || typeof input.controls_enabled !== "boolean") {
    return null;
  }
  return {
    target_ms: Math.round(targetMs),
    tolerance_ms: Math.round(toleranceMs),
    mode: input.mode,
    controls_enabled: input.controls_enabled
  };
}

function createDatabase(filePath) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const db = new Database(filePath);
  db.pragma("journal_mode = WAL");
  db.pragma("foreign_keys = ON");
  db.exec(`
    CREATE TABLE IF NOT EXISTS game_sessions (
      id TEXT PRIMARY KEY,
      code TEXT NOT NULL UNIQUE,
      target_ms INTEGER NOT NULL DEFAULT 10000,
      tolerance_ms INTEGER NOT NULL DEFAULT 0,
      mode TEXT NOT NULL DEFAULT 'fair',
      controls_enabled INTEGER NOT NULL DEFAULT 1,
      phase TEXT NOT NULL DEFAULT 'ready',
      started_at INTEGER,
      round_target_ms INTEGER,
      round_tolerance_ms INTEGER,
      actual_ms REAL,
      official_ms REAL,
      participant TEXT,
      bonus_pending INTEGER NOT NULL DEFAULT 0,
      bonus_participant TEXT,
      host_awarded INTEGER NOT NULL DEFAULT 0,
      last_result_id INTEGER,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS app_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS admin_credentials (
      id INTEGER PRIMARY KEY CHECK(id = 1),
      salt TEXT NOT NULL,
      password_hash TEXT NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS results (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id TEXT NOT NULL REFERENCES game_sessions(id),
      participant TEXT NOT NULL,
      actual_ms REAL NOT NULL,
      official_ms REAL NOT NULL,
      adjustment_ms REAL NOT NULL DEFAULT 0,
      outcome TEXT NOT NULL,
      mode TEXT NOT NULL,
      host_awarded INTEGER NOT NULL DEFAULT 0,
      target_ms INTEGER NOT NULL,
      tolerance_ms INTEGER NOT NULL,
      created_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS admin_audit (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      action TEXT NOT NULL,
      details TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );
  `);
  return db;
}

function createGameServer(options = {}) {
  const db = options.db || createDatabase(options.dbPath || process.env.DB_PATH || path.join(__dirname, "data", "perfect-stop.sqlite"));
  const app = express();
  const server = require("node:http").createServer(app);
  const io = new Server(server, { serveClient: true, transports: ["websocket", "polling"] });
  const production = (options.nodeEnv || process.env.NODE_ENV) === "production";
  const sessionSecret = options.sessionSecret || process.env.SESSION_SECRET;
  if (!sessionSecret || sessionSecret.length < 32) throw new Error("SESSION_SECRET must contain at least 32 characters.");

  const sessionDbPath = path.join(path.dirname(options.dbPath || process.env.DB_PATH || path.join(__dirname, "data", "perfect-stop.sqlite")), "admin-sessions.sqlite");
  const adminSessionStore = new SQLiteSessionStore(sessionDbPath);
  const sessionMiddleware = session({
    name: SESSION_COOKIE,
    secret: sessionSecret,
    store: adminSessionStore,
    resave: false,
    saveUninitialized: false,
    cookie: { httpOnly: true, sameSite: "strict", secure: production, maxAge: 8 * 60 * 60 * 1000 }
  });
  const statements = {
    session: db.prepare("SELECT * FROM game_sessions WHERE id = ?"),
    active: db.prepare("SELECT value FROM app_meta WHERE key = 'active_session_id'"),
    sessionByCode: db.prepare("SELECT * FROM game_sessions WHERE code = ?"),
    insertSession: db.prepare("INSERT INTO game_sessions (id, code, target_ms, tolerance_ms, mode, controls_enabled, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)"),
    updateSession: db.prepare("UPDATE game_sessions SET target_ms = ?, tolerance_ms = ?, mode = ?, controls_enabled = ?, updated_at = ? WHERE id = ?"),
    setActive: db.prepare("INSERT INTO app_meta (key, value) VALUES ('active_session_id', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value"),
    action: db.prepare("INSERT INTO admin_audit (action, details, created_at) VALUES (?, ?, ?)"),
    history: db.prepare(`SELECT r.id, r.participant, r.actual_ms, r.official_ms, r.adjustment_ms, r.outcome, r.mode,
      r.host_awarded, r.target_ms, r.tolerance_ms, r.created_at, g.code AS session_code
      FROM results r JOIN game_sessions g ON g.id = r.session_id ORDER BY r.id DESC LIMIT 100`),
    audit: db.prepare("SELECT action, details, created_at FROM admin_audit ORDER BY id DESC LIMIT 100"),
    latestResult: db.prepare("SELECT * FROM results WHERE id = ? AND session_id = ?"),
    result: db.prepare("SELECT * FROM results WHERE id = ?")
  };

  function audit(action, details) {
    statements.action.run(action, JSON.stringify(details), Date.now());
  }

  function currentSession() {
    const active = statements.active.get();
    return active ? statements.session.get(active.value) : null;
  }

  function toPublicState(row) {
    if (!row) return null;
    return {
      id: row.id, code: row.code, target_ms: row.target_ms, tolerance_ms: row.tolerance_ms,
      mode: row.mode, controls_enabled: Boolean(row.controls_enabled), phase: row.phase,
      started_at: row.started_at, round_target_ms: row.round_target_ms,
      round_tolerance_ms: row.round_tolerance_ms, actual_ms: row.actual_ms,
      official_ms: row.official_ms, participant: row.participant,
      bonus_pending: Boolean(row.bonus_pending), bonus_participant: row.bonus_participant,
      host_awarded: Boolean(row.host_awarded),
      updated_at: row.updated_at
    };
  }

  function emitState(row) {
    if (row) io.to(row.id).emit("game:state", toPublicState(row));
  }

  function emitAdminUpdate(row) {
    if (row) io.to(`admin:${row.id}`).emit("admin:update", toPublicState(row));
  }

  function publish(row) {
    emitState(row);
    emitAdminUpdate(row);
  }

  function insertSession(settings) {
    const id = crypto.randomUUID();
    let code;
    do { code = String(crypto.randomInt(100000, 1_000_000)); }
    while (statements.sessionByCode.get(code));
    const now = Date.now();
    statements.insertSession.run(id, code, settings.target_ms, settings.tolerance_ms, settings.mode, settings.controls_enabled ? 1 : 0, now, now);
    statements.setActive.run(id);
    return statements.session.get(id);
  }

  if (!statements.active.get()) insertSession({ target_ms: DEFAULT_TARGET_MS, tolerance_ms: 0, mode: "fair", controls_enabled: true });

  app.disable("x-powered-by");
  if (production) app.set("trust proxy", 1);
  app.use(helmet({
    contentSecurityPolicy: { directives: { connectSrc: ["'self'", "ws:", "wss:"], scriptSrc: ["'self'"], styleSrc: ["'self'"], imgSrc: ["'self'", "data:"], objectSrc: ["'none'"] } },
    crossOriginEmbedderPolicy: false
  }));
  app.use(express.json({ limit: "16kb" }));
  app.use(sessionMiddleware);
  io.engine.use(sessionMiddleware);

  function requireAdmin(req, res, next) {
    if (req.session && req.session.isAdmin === true) return next();
    res.status(401).json({ error: "Authentication required." });
  }

  function originCheck(req, res, next) {
    const origin = req.get("origin");
    if (origin && new URL(origin).host !== req.get("host")) return res.status(403).json({ error: "Cross-origin request rejected." });
    next();
  }

  const loginLimiter = rateLimit({ windowMs: 15 * 60 * 1000, limit: 10, standardHeaders: true, legacyHeaders: false });
  const passwordChangeLimiter = rateLimit({ windowMs: 15 * 60 * 1000, limit: 5, standardHeaders: true, legacyHeaders: false });
  app.get("/health", (_req, res) => res.json({ ok: true }));
  app.get("/api/auth/me", (req, res) => res.json({ authenticated: req.session.isAdmin === true }));
  app.post("/api/auth/login", originCheck, loginLimiter, async (req, res, next) => {
    try {
      const password = req.body && req.body.password;
      const stored = db.prepare("SELECT salt, password_hash FROM admin_credentials WHERE id = 1").get();
      if (typeof password !== "string" || !stored || !(await verifyPassword(password, { salt: stored.salt, hash: stored.password_hash }))) {
        return res.status(401).json({ error: "Incorrect password." });
      }
      req.session.regenerate((error) => {
        if (error) return next(error);
        req.session.isAdmin = true;
        req.session.save((saveError) => {
          if (saveError) return next(saveError);
          res.json({ authenticated: true });
        });
      });
    } catch (error) {
      next(error);
    }
  });
  app.post("/api/auth/password", originCheck, requireAdmin, passwordChangeLimiter, async (req, res, next) => {
    try {
      const { currentPassword, newPassword } = req.body || {};
      if (typeof currentPassword !== "string" || typeof newPassword !== "string") {
        return res.status(400).json({ error: "Enter your current and new passwords." });
      }
      if (newPassword.length < 12 || newPassword.length > 256) {
        return res.status(400).json({ error: "New password must be between 12 and 256 characters." });
      }
      const stored = db.prepare("SELECT salt, password_hash FROM admin_credentials WHERE id = 1").get();
      if (!stored || !(await verifyPassword(currentPassword, { salt: stored.salt, hash: stored.password_hash }))) {
        return res.status(401).json({ error: "Current password is incorrect." });
      }
      const credentials = await hashPassword(newPassword);
      db.prepare("UPDATE admin_credentials SET salt = ?, password_hash = ?, updated_at = ? WHERE id = 1")
        .run(credentials.salt, credentials.hash, Date.now());
      audit("admin_password_changed", {});
      res.json({ changed: true });
    } catch (error) {
      next(error);
    }
  });
  app.post("/api/auth/logout", originCheck, requireAdmin, (req, res, next) => {
    req.session.destroy((error) => {
      if (error) return next(error);
      res.clearCookie(SESSION_COOKIE, { httpOnly: true, sameSite: "strict", secure: production });
      res.json({ authenticated: false });
    });
  });

  app.get("/api/game/current", (_req, res) => res.json({ game: toPublicState(currentSession()) }));
  app.get("/api/game/:sessionId", (req, res) => {
    const row = statements.session.get(req.params.sessionId);
    if (!row) return res.status(404).json({ error: "Game session not found." });
    res.json({ game: toPublicState(row) });
  });

  app.get("/api/admin/session", requireAdmin, (_req, res) => res.json({ game: toPublicState(currentSession()) }));
  app.get("/api/admin/history", requireAdmin, (_req, res) => res.json({ results: statements.history.all() }));
  app.get("/api/admin/audit", requireAdmin, (_req, res) => res.json({ actions: statements.audit.all() }));
  app.post("/api/admin/sessions", originCheck, requireAdmin, (req, res) => {
    const previous = currentSession();
    const settings = validateSettings({
      target_ms: req.body?.target_ms ?? previous?.target_ms ?? DEFAULT_TARGET_MS,
      tolerance_ms: req.body?.tolerance_ms ?? previous?.tolerance_ms ?? 0,
      mode: req.body?.mode ?? previous?.mode ?? "fair",
      controls_enabled: req.body?.controls_enabled ?? true
    });
    if (!settings) return res.status(400).json({ error: "Invalid session settings." });
    const row = insertSession(settings);
    audit("session_created", { session_id: row.id, code: row.code });
    publish(row);
    io.emit("game:active", toPublicState(row));
    res.status(201).json({ game: toPublicState(row) });
  });
  app.put("/api/admin/settings", originCheck, requireAdmin, (req, res) => {
    const settings = validateSettings(req.body || {});
    if (!settings) return res.status(400).json({ error: "Invalid game settings." });
    const row = currentSession();
    if (!row) return res.status(404).json({ error: "No active game session." });
    statements.updateSession.run(settings.target_ms, settings.tolerance_ms, settings.mode, settings.controls_enabled ? 1 : 0, Date.now(), row.id);
    audit("settings_updated", { session_id: row.id, ...settings });
    const updated = statements.session.get(row.id);
    publish(updated);
    res.json({ game: toPublicState(updated) });
  });
  app.post("/api/admin/actions", originCheck, requireAdmin, (req, res) => {
    const row = currentSession();
    if (!row) return res.status(404).json({ error: "No active game session." });
    const outcome = runAdminAction(row, req.body || {});
    if (outcome.error) return res.status(outcome.status || 400).json({ error: outcome.error });
    if (outcome.action) audit(outcome.action, { session_id: row.id, ...outcome.details });
    publish(outcome.row);
    res.json({ game: toPublicState(outcome.row), result: outcome.result || null });
  });

  function commitResult(row, actualMs, participant, hostAwarded) {
    const targetMs = row.round_target_ms ?? row.target_ms;
    const toleranceMs = row.round_tolerance_ms ?? row.tolerance_ms;
    const outcome = hostAwarded ? "host-awarded" : isWinner(actualMs, targetMs, toleranceMs) ? "win" : "loss";
    const result = db.prepare(`
      INSERT INTO results (session_id, participant, actual_ms, official_ms, outcome, mode, host_awarded, target_ms, tolerance_ms, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(row.id, participant || "Participant", actualMs, actualMs, outcome, row.mode, hostAwarded ? 1 : 0, targetMs, toleranceMs, Date.now());
    db.prepare(`
      UPDATE game_sessions SET phase = 'done', actual_ms = ?, official_ms = ?, participant = ?,
        host_awarded = ?, bonus_pending = 0, bonus_participant = NULL, last_result_id = ?, updated_at = ? WHERE id = ?
    `).run(actualMs, actualMs, participant || "Participant", hostAwarded ? 1 : 0, result.lastInsertRowid, Date.now(), row.id);
    return statements.session.get(row.id);
  }

  function runAdminAction(row, body) {
    switch (body.action) {
      case "start": {
        if (row.phase === "running") return { error: "A round is already running." };
        const startsAt = Date.now() + 400;
        db.prepare(`UPDATE game_sessions SET phase='running', started_at=?, round_target_ms=target_ms, round_tolerance_ms=tolerance_ms,
          actual_ms=NULL, official_ms=NULL, participant=NULL, host_awarded=0, updated_at=? WHERE id=?`)
          .run(startsAt, Date.now(), row.id);
        return { row: statements.session.get(row.id), action: "round_started", details: { starts_at: startsAt } };
      }
      case "stop": {
        if (row.phase !== "running") return { error: "No round is running." };
        const measured = Math.max(0, Date.now() - row.started_at);
        const participant = row.bonus_pending && row.bonus_participant ? row.bonus_participant : row.participant || "Participant";
        const updated = commitResult(row, measured, participant, Boolean(row.bonus_pending));
        return { row: updated, action: "round_stopped_by_host", details: { measured_ms: measured } };
      }
      case "reset": {
        db.prepare(`UPDATE game_sessions SET phase='ready', started_at=NULL, actual_ms=NULL, official_ms=NULL, participant=NULL,
          round_target_ms=target_ms, round_tolerance_ms=tolerance_ms, host_awarded=0, updated_at=? WHERE id=?`).run(Date.now(), row.id);
        return { row: statements.session.get(row.id), action: "round_reset", details: {} };
      }
      case "bonus-next": {
        if (row.mode !== "host-assisted") return { error: "Switch to Host-Assisted Mode to award a bonus win." };
        const participant = cleanName(body.participant);
        db.prepare("UPDATE game_sessions SET bonus_pending=1, bonus_participant=?, updated_at=? WHERE id=?").run(participant, Date.now(), row.id);
        return { row: statements.session.get(row.id), action: "bonus_armed", details: { participant } };
      }
      case "bonus-cancel": {
        db.prepare("UPDATE game_sessions SET bonus_pending=0, bonus_participant=NULL, updated_at=? WHERE id=?").run(Date.now(), row.id);
        return { row: statements.session.get(row.id), action: "bonus_cancelled", details: {} };
      }
      case "bonus-last":
      case "host-win": {
        if (row.mode !== "host-assisted") return { error: "Switch to Host-Assisted Mode to award a host win." };
        if (row.phase !== "done" || !row.last_result_id) return { error: "There is no completed result to award." };
        const participant = cleanName(body.participant);
        db.prepare("UPDATE results SET outcome='host-awarded', host_awarded=1, participant=CASE WHEN ?='' THEN participant ELSE ? END WHERE id=?")
          .run(participant, participant, row.last_result_id);
        db.prepare("UPDATE game_sessions SET host_awarded=1, participant=CASE WHEN ?='' THEN participant ELSE ? END, updated_at=? WHERE id=?")
          .run(participant, participant, Date.now(), row.id);
        return { row: statements.session.get(row.id), action: "host_win_awarded", details: { result_id: row.last_result_id, participant } };
      }
      case "adjust-result": {
        if (row.mode !== "host-assisted") return { error: "Switch to Host-Assisted Mode to adjust an official result." };
        if (row.phase !== "done" || !row.last_result_id) return { error: "There is no completed result to adjust." };
        const officialMs = Number(body.official_ms);
        if (!Number.isFinite(officialMs) || officialMs < 0 || officialMs > MAX_TARGET_MS) return { error: "Official result must be between 0 and 3,600,000 milliseconds." };
        const result = statements.latestResult.get(row.last_result_id, row.id);
        if (!result) return { error: "The result is no longer available." };
        const delta = officialMs - result.actual_ms;
        const outcome = result.host_awarded ? "host-awarded" : isWinner(officialMs, result.target_ms, result.tolerance_ms) ? "win" : "loss";
        const participant = cleanName(body.participant);
        db.prepare(`UPDATE results SET official_ms=?, adjustment_ms=?, outcome=?, participant=CASE WHEN ?='' THEN participant ELSE ? END WHERE id=?`)
          .run(officialMs, delta, outcome, participant, participant, row.last_result_id);
        db.prepare("UPDATE game_sessions SET official_ms=?, participant=CASE WHEN ?='' THEN participant ELSE ? END, updated_at=? WHERE id=?")
          .run(officialMs, participant, participant, Date.now(), row.id);
        return { row: statements.session.get(row.id), action: "official_result_adjusted", details: { result_id: row.last_result_id, previous_official_ms: result.official_ms, official_ms: officialMs, adjustment_ms: delta } };
      }
      case "reset-settings": {
        db.prepare(`UPDATE game_sessions SET target_ms=?, tolerance_ms=0, mode='fair', controls_enabled=1, bonus_pending=0,
          bonus_participant=NULL, updated_at=? WHERE id=?`).run(DEFAULT_TARGET_MS, Date.now(), row.id);
        return { row: statements.session.get(row.id), action: "settings_reset", details: {} };
      }
      default:
        return { error: "Unsupported administrative action." };
    }
  }

  function cleanName(value) {
    return typeof value === "string" ? value.trim().replace(/\s+/g, " ").slice(0, 60) : "";
  }

  io.use((socket, next) => {
    if (socket.request.session?.isAdmin === true) socket.data.isAdmin = true;
    next();
  });
  io.on("connection", (socket) => {
    const acknowledge = (callback, response) => {
      if (typeof callback === "function") callback(response);
    };
    socket.emit("clock:sync", { server_time: Date.now() });
    socket.on("clock:sync", (payload, callback) => {
      callback?.({ server_time: Date.now(), client_sent: Number(payload?.client_sent) || 0 });
    });
    socket.on("player:join", (payload, callback) => {
      const row = typeof payload?.session_id === "string" ? statements.session.get(payload.session_id) : currentSession();
      if (!row) return acknowledge(callback, { ok: false, error: "Game session not found." });
      if (socket.data.playerSessionId) socket.leave(socket.data.playerSessionId);
      socket.data.playerSessionId = row.id;
      socket.join(row.id);
      socket.emit("game:state", toPublicState(row));
      acknowledge(callback, { ok: true, game: toPublicState(row) });
    });
    socket.on("admin:join", (payload, callback) => {
      if (!socket.data.isAdmin) return acknowledge(callback, { ok: false, error: "Authentication required." });
      const row = payload?.session_id ? statements.session.get(payload.session_id) : currentSession();
      if (!row) return acknowledge(callback, { ok: false, error: "Game session not found." });
      if (socket.data.adminSessionId) socket.leave(`admin:${socket.data.adminSessionId}`);
      socket.data.adminSessionId = row.id;
      socket.join(`admin:${row.id}`);
      acknowledge(callback, { ok: true, game: toPublicState(row) });
    });
    socket.on("player:start", (payload, callback) => {
      const row = statements.session.get(payload?.session_id);
      if (!row || !row.controls_enabled) return acknowledge(callback, { ok: false, error: "Player controls are disabled." });
      const outcome = runAdminAction(row, { action: "start" });
      if (outcome.error) return acknowledge(callback, { ok: false, error: outcome.error });
      publish(outcome.row);
      acknowledge(callback, { ok: true, game: toPublicState(outcome.row) });
    });
    socket.on("player:stop", (payload, callback) => {
      const row = statements.session.get(payload?.session_id);
      const elapsed = Number(payload?.elapsed_ms);
      if (!row || row.phase !== "running" || !row.controls_enabled) return acknowledge(callback, { ok: false, error: "Round is not accepting player stops." });
      if (!Number.isFinite(elapsed) || elapsed < 0 || elapsed > MAX_TARGET_MS * 10) return acknowledge(callback, { ok: false, error: "Invalid stopping time." });
      const participantName = row.bonus_pending && row.bonus_participant ? row.bonus_participant : cleanName(payload?.participant) || "Participant";
      const updated = commitResult(row, elapsed, participantName, Boolean(row.bonus_pending));
      publish(updated);
      io.to(`admin:${row.id}`).emit("admin:history-changed");
      acknowledge(callback, { ok: true, game: toPublicState(updated) });
    });
    socket.on("player:reset", (payload, callback) => {
      const row = statements.session.get(payload?.session_id);
      if (!row || !row.controls_enabled) return acknowledge(callback, { ok: false, error: "Player controls are disabled." });
      const outcome = runAdminAction(row, { action: "reset" });
      if (outcome.error) return acknowledge(callback, { ok: false, error: outcome.error });
      publish(outcome.row);
      acknowledge(callback, { ok: true, game: toPublicState(outcome.row) });
    });
    socket.on("admin:action", (body, callback) => {
      if (!socket.data.isAdmin) return acknowledge(callback, { ok: false, error: "Authentication required." });
      if (!body || typeof body !== "object" || Array.isArray(body)) {
        return acknowledge(callback, { ok: false, error: "Invalid administrative command." });
      }
      const row = body?.session_id ? statements.session.get(body.session_id) : currentSession();
      if (!row) return acknowledge(callback, { ok: false, error: "Game session not found." });
      const outcome = runAdminAction(row, body);
      if (outcome.error) return acknowledge(callback, { ok: false, error: outcome.error });
      if (outcome.action) audit(outcome.action, { session_id: row.id, ...outcome.details });
      publish(outcome.row);
      acknowledge(callback, { ok: true, game: toPublicState(outcome.row) });
      if (["stop", "bonus-last", "host-win", "adjust-result"].includes(body.action)) {
        io.to(`admin:${row.id}`).emit("admin:history-changed");
      }
    });
  });

  app.get("/styles.css", (_req, res) => res.sendFile(path.join(__dirname, "styles.css")));
  app.get("/responsive.css", (_req, res) => res.sendFile(path.join(__dirname, "responsive.css")));
  app.get("/player.js", (_req, res) => res.sendFile(path.join(__dirname, "player.js")));
  app.get("/admin.js", (_req, res) => res.sendFile(path.join(__dirname, "admin.js")));
  app.get("/", (_req, res) => res.sendFile(path.join(__dirname, "index.html")));
  app.get("/admin", (_req, res) => res.sendFile(path.join(__dirname, "admin.html")));
  app.use((error, _req, res, _next) => {
    console.error("Request failed:", error);
    res.status(500).json({ error: "The server could not complete the request." });
  });

  return { app, server, io, db, adminSessionStore, close: () => new Promise((resolve, reject) => {
    io.close(() => {
      try {
        adminSessionStore.close();
        db.close();
        resolve();
      } catch (error) { reject(error); }
    });
  }) };
}

async function bootstrapAdmin(db, password) {
  const existing = db.prepare("SELECT id FROM admin_credentials WHERE id=1").get();
  if (existing) return;
  if (typeof password !== "string" || password.length < 12) {
    throw new Error("Set ADMIN_PASSWORD to a password of at least 12 characters before starting the server.");
  }
  const credentials = await hashPassword(password);
  db.prepare("INSERT INTO admin_credentials (id, salt, password_hash, updated_at) VALUES (1, ?, ?, ?)")
    .run(credentials.salt, credentials.hash, Date.now());
}

async function main() {
  const db = createDatabase(process.env.DB_PATH || path.join(__dirname, "data", "perfect-stop.sqlite"));
  try {
    await bootstrapAdmin(db, process.env.ADMIN_PASSWORD);
  } catch (error) {
    db.close();
    throw error;
  }
  const appServer = createGameServer({ db });
  const port = Number(process.env.PORT || 8000);
  const host = process.env.HOST || "0.0.0.0";
  appServer.server.listen(port, host, () => {
    console.log(`Perfect Stop Challenge listening on http://${host}:${port}`);
    console.log(`Admin dashboard: http://localhost:${port}/admin`);
  });
  const shutdown = () => appServer.close().then(() => process.exit(0), (error) => {
    console.error("Shutdown failed:", error);
    process.exit(1);
  });
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

if (require.main === module) {
  main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}

module.exports = { bootstrapAdmin, createDatabase, createGameServer, hashPassword, isWinner, roundedCentiseconds, validateSettings };
