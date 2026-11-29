"use strict";

const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { DatabaseSync } = require("node:sqlite");

const PORT = Number(process.env.PORT || 8084);
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, "data");
const TOKEN = process.env.AGGREGATOR_API_TOKEN || "";
const USER = process.env.DASHBOARD_USERNAME || "";
const PASS = process.env.DASHBOARD_PASSWORD || "";
const PUBLIC_DIR = path.join(__dirname, "public");
if (!TOKEN) throw new Error("AGGREGATOR_API_TOKEN must be set");
if (!USER || !PASS) throw new Error("DASHBOARD_USERNAME and DASHBOARD_PASSWORD must be set");
const SESSION_COOKIE = "rewards_central_session";
const SESSION_TTL_MS = 12 * 60 * 60 * 1000;
const sessions = new Map();
const loginFailures = new Map();
fs.mkdirSync(DATA_DIR, { recursive: true });
const db = new DatabaseSync(path.join(DATA_DIR, "aggregator.sqlite"));
db.exec(`CREATE TABLE IF NOT EXISTS clusters (
  name TEXT PRIMARY KEY,
  received_at TEXT NOT NULL,
  payload TEXT NOT NULL
) STRICT`);
const getClusters = db.prepare("SELECT name, received_at AS receivedAt, payload FROM clusters ORDER BY name COLLATE NOCASE");
const upsertCluster = db.prepare(`INSERT INTO clusters (name, received_at, payload) VALUES (?, ?, ?)
  ON CONFLICT(name) DO UPDATE SET received_at=excluded.received_at, payload=excluded.payload`);

function json(res, status, body) {
  const data = JSON.stringify(body);
  res.writeHead(status, { ...securityHeaders(), "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", "Content-Length": Buffer.byteLength(data) });
  res.end(data);
}
function securityHeaders() {
  return {
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "DENY",
    "Referrer-Policy": "no-referrer",
  };
}
function safeEqual(value, expected) {
  const a = Buffer.from(String(value || "")); const b = Buffer.from(String(expected || ""));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
function apiAuthorized(req) {
  const match = String(req.headers.authorization || "").match(/^Bearer\s+(.+)$/i);
  return Boolean(match && safeEqual(match[1], TOKEN));
}
function requestCookie(req, name) {
  const prefix = `${name}=`;
  const value = String(req.headers.cookie || "").split(";").map((part) => part.trim()).find((part) => part.startsWith(prefix));
  return value ? value.slice(prefix.length) : "";
}
function webSession(req) {
  const token = requestCookie(req, SESSION_COOKIE);
  const session = token && sessions.get(token);
  if (!session) return null;
  if (session.expiresAt <= Date.now()) {
    sessions.delete(token);
    return null;
  }
  return { token, ...session };
}
function sameOrigin(req) {
  const origin = req.headers.origin;
  if (!origin) return true;
  try { return new URL(origin).host === req.headers.host; }
  catch { return false; }
}
function loginKey(req) {
  return String(req.headers["cf-connecting-ip"] || req.socket.remoteAddress || "unknown");
}
function loginBlocked(req) {
  const key = loginKey(req);
  const now = Date.now();
  const existing = loginFailures.get(key);
  if (!existing || existing.resetAt <= now) {
    loginFailures.set(key, { count: 0, resetAt: now + 15 * 60 * 1000 });
    return false;
  }
  return existing.count >= 10;
}
function recordLoginFailure(req, success) {
  const key = loginKey(req);
  if (success) { loginFailures.delete(key); return; }
  const existing = loginFailures.get(key) || { count: 0, resetAt: Date.now() + 15 * 60 * 1000 };
  existing.count += 1;
  loginFailures.set(key, existing);
}
function setSessionCookie(res, token) {
  res.setHeader("Set-Cookie", `${SESSION_COOKIE}=${token}; Path=/; Max-Age=${SESSION_TTL_MS / 1000}; HttpOnly; Secure; SameSite=Strict`);
}
function clearSessionCookie(res) {
  res.setHeader("Set-Cookie", `${SESSION_COOKIE}=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Strict`);
}
function readBody(req, limit = 10_000_000) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on("data", (chunk) => { size += chunk.length; if (size > limit) { reject(new Error("Request body too large")); req.destroy(); } else chunks.push(chunk); });
    req.on("end", () => { try { resolve(JSON.parse(Buffer.concat(chunks).toString("utf8"))); } catch { reject(new Error("Invalid JSON body")); } });
    req.on("error", reject);
  });
}
function dashboardData() {
  const clusters = getClusters.all().map((row) => ({ ...row, payload: JSON.parse(row.payload) }));
  const accounts = clusters.flatMap((cluster) => (cluster.payload.accounts || []).map((account) => ({ ...account, cluster: cluster.name })));
  const points = accounts.reduce((sum, account) => sum + (Number(account.lastPoints) || 0), 0);
  const gainedToday = accounts.reduce((sum, account) => sum + (Number(account.lastGained) || 0), 0);
  return { clusters, accounts, totals: { clusters: clusters.length, accounts: accounts.length, points, gainedToday } };
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, "http://localhost");
  const { pathname } = url;
  if (pathname === "/api/health" && req.method === "GET") return json(res, 200, { ok: true });
  if (pathname === "/api/login" && req.method === "POST") {
    if (!sameOrigin(req)) return json(res, 403, { error: "Login request origin was rejected." });
    if (loginBlocked(req)) return json(res, 429, { error: "Too many login attempts. Try again in 15 minutes." });
    try {
      const body = await readBody(req, 4096);
      const valid = safeEqual(body.username, USER) && safeEqual(body.password, PASS);
      recordLoginFailure(req, valid);
      if (!valid) return json(res, 401, { error: "Username or password is incorrect." });
      for (const [token, session] of sessions) {
        if (session.expiresAt <= Date.now()) sessions.delete(token);
      }
      while (sessions.size >= 100) sessions.delete(sessions.keys().next().value);
      const sessionToken = crypto.randomBytes(32).toString("hex");
      const expiresAt = Date.now() + SESSION_TTL_MS;
      sessions.set(sessionToken, { username: USER, expiresAt });
      setSessionCookie(res, sessionToken);
      return json(res, 200, { ok: true, expiresAt });
    } catch (error) { return json(res, 400, { error: error.message }); }
  }
  if (pathname === "/api/session" && req.method === "GET") {
    const session = webSession(req);
    return session ? json(res, 200, { authenticated: true, username: session.username, expiresAt: session.expiresAt }) : json(res, 401, { authenticated: false });
  }
  if (pathname === "/api/logout" && req.method === "POST") {
    if (!sameOrigin(req)) return json(res, 403, { error: "Logout request origin was rejected." });
    const session = webSession(req);
    if (session) sessions.delete(session.token);
    clearSessionCookie(res);
    return json(res, 200, { ok: true });
  }
  if ((pathname === "/api/test" || pathname === "/api/ingest") && req.method === "POST") {
    if (!apiAuthorized(req)) return json(res, 401, { error: "Invalid API token." });
    try {
      const body = await readBody(req);
      if (pathname === "/api/test") return json(res, 200, { ok: true, message: "Connection and API token verified." });
      const name = String(body.clusterName || "").trim().slice(0, 120);
      if (!name) return json(res, 400, { error: "clusterName is required." });
      if (!Array.isArray(body.accounts)) return json(res, 400, { error: "accounts must be an array." });
      body.clusterName = name;
      body.sentAt = body.sentAt || new Date().toISOString();
      const receivedAt = new Date().toISOString();
      upsertCluster.run(name, receivedAt, JSON.stringify(body));
      return json(res, 200, { ok: true, receivedAt, clusterName: name, accounts: body.accounts.length });
    } catch (error) { return json(res, 400, { error: error.message }); }
  }
  const loginFiles = new Set(["/login", "/login.css", "/login.js"]);
  if (loginFiles.has(pathname)) {
    if (webSession(req)) {
      res.writeHead(302, { ...securityHeaders(), Location: "/", "Cache-Control": "no-store" });
      return res.end();
    }
  } else if (!webSession(req)) {
    if (pathname.startsWith("/api/")) return json(res, 401, { error: "Login required." });
    res.writeHead(302, { ...securityHeaders(), Location: "/login", "Cache-Control": "no-store" });
    return res.end();
  }
  if (pathname === "/api/dashboard" && req.method === "GET") return json(res, 200, dashboardData());
  if (pathname.startsWith("/api/cluster/") && req.method === "GET") {
    const name = decodeURIComponent(pathname.slice("/api/cluster/".length));
    const row = getClusters.all().find((item) => item.name === name);
    return row ? json(res, 200, { name: row.name, receivedAt: row.receivedAt, payload: JSON.parse(row.payload) }) : json(res, 404, { error: "Cluster not found." });
  }
  const file = pathname === "/" ? "index.html" : pathname === "/login" ? "login.html" : pathname.slice(1);
  if (file.includes("..") || file.includes("\\")) return json(res, 400, { error: "Invalid path." });
  const filePath = path.join(PUBLIC_DIR, file);
  fs.readFile(filePath, (error, content) => {
    if (error) return json(res, 404, { error: "Not found." });
    const type = file.endsWith(".css") ? "text/css; charset=utf-8" : file.endsWith(".js") ? "text/javascript; charset=utf-8" : "text/html; charset=utf-8";
    res.writeHead(200, { ...securityHeaders(), "Content-Type": type, "Cache-Control": "no-store" }); res.end(content);
  });
});
server.listen(PORT, "0.0.0.0", () => console.log(`reward-dashboard-back listening on :${PORT}`));
for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => { db.close(); server.close(() => process.exit(0)); });
