"use strict";

const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { DatabaseSync } = require("node:sqlite");
const { generateTotp, sanitizePayloadForClient } = require("./lib/totp");

const PORT = Number(process.env.PORT || 8084);
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, "data");
const TOKEN = process.env.AGGREGATOR_API_TOKEN || "";
const USER = process.env.DASHBOARD_USERNAME || "";
const PASS = process.env.DASHBOARD_PASSWORD || "";
const PUBLIC_DIR = path.join(__dirname, "public");
const CLUSTER_OFFLINE_MS = 30 * 60 * 1000;
if (!TOKEN) throw new Error("AGGREGATOR_API_TOKEN must be set");
if (!USER || !PASS) throw new Error("DASHBOARD_USERNAME and DASHBOARD_PASSWORD must be set");
const SESSION_COOKIE = "rewards_central_session";
const SESSION_TTL_MS = 12 * 60 * 60 * 1000;
const sessions = new Map();
const loginFailures = new Map();
const CALC_SECRET = crypto.randomBytes(32);
const calcRateBuckets = new Map();
const usedChallengeNonces = new Map();
fs.mkdirSync(DATA_DIR, { recursive: true });
const db = new DatabaseSync(path.join(DATA_DIR, "aggregator.sqlite"));
const createUsersStore = require("./lib/users-store");
const usersStore = createUsersStore(db, { adminUsername: USER, adminPassword: PASS, legacyIngestToken: TOKEN });

db.exec(`CREATE TABLE IF NOT EXISTS clusters (
  cluster_id TEXT PRIMARY KEY,
  owner_user_id TEXT NOT NULL DEFAULT 'admin',
  name TEXT NOT NULL,
  received_at TEXT NOT NULL,
  last_seen_at TEXT,
  payload TEXT NOT NULL,
  source_name TEXT,
  status TEXT NOT NULL DEFAULT 'approved',
  account_count INTEGER NOT NULL DEFAULT 0,
  name_managed INTEGER NOT NULL DEFAULT 0,
  legacy_identity INTEGER NOT NULL DEFAULT 0,
  UNIQUE(owner_user_id, name)
) STRICT`);
const clusterColumns = new Set(db.prepare("PRAGMA table_info(clusters)").all().map((column) => column.name));
if (!clusterColumns.has("cluster_id")) db.exec("ALTER TABLE clusters ADD COLUMN cluster_id TEXT");
if (!clusterColumns.has("owner_user_id")) db.exec("ALTER TABLE clusters ADD COLUMN owner_user_id TEXT NOT NULL DEFAULT 'admin'");
if (!clusterColumns.has("source_name")) db.exec("ALTER TABLE clusters ADD COLUMN source_name TEXT");
if (!clusterColumns.has("status")) db.exec("ALTER TABLE clusters ADD COLUMN status TEXT NOT NULL DEFAULT 'approved'");
if (!clusterColumns.has("account_count")) db.exec("ALTER TABLE clusters ADD COLUMN account_count INTEGER NOT NULL DEFAULT 0");
if (!clusterColumns.has("name_managed")) db.exec("ALTER TABLE clusters ADD COLUMN name_managed INTEGER NOT NULL DEFAULT 0");
if (!clusterColumns.has("legacy_identity")) db.exec("ALTER TABLE clusters ADD COLUMN legacy_identity INTEGER NOT NULL DEFAULT 0");
if (!clusterColumns.has("last_seen_at")) db.exec("ALTER TABLE clusters ADD COLUMN last_seen_at TEXT");
db.exec("UPDATE clusters SET last_seen_at = received_at WHERE last_seen_at IS NULL AND received_at != ''");
const migrateLegacyIdentity = db.prepare("UPDATE clusters SET cluster_id = ?, source_name = ?, account_count = ?, legacy_identity = 1 WHERE name = ? AND cluster_id IS NULL");
for (const legacy of db.prepare("SELECT name, payload FROM clusters WHERE cluster_id IS NULL").all()) {
  let payload = {};
  try { payload = JSON.parse(legacy.payload); } catch {}
  migrateLegacyIdentity.run(`legacy_${crypto.randomUUID()}`, String(payload.clusterName || legacy.name), Array.isArray(payload.accounts) ? payload.accounts.length : 0, legacy.name);
}
// Upgrade legacy clusters table (where name was global PRIMARY KEY) to multi-tenant schema (cluster_id PK + UNIQUE(owner_user_id, name))
const clustersSql = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='clusters'").get()?.sql || "";
if (clustersSql && !clustersSql.includes("UNIQUE(owner_user_id, name)")) {
  db.exec("BEGIN IMMEDIATE");
  try {
    db.exec(`CREATE TABLE clusters_v2 (
      cluster_id TEXT PRIMARY KEY,
      owner_user_id TEXT NOT NULL DEFAULT 'admin',
      name TEXT NOT NULL,
      received_at TEXT NOT NULL,
      last_seen_at TEXT,
      payload TEXT NOT NULL,
      source_name TEXT,
      status TEXT NOT NULL DEFAULT 'approved',
      account_count INTEGER NOT NULL DEFAULT 0,
      name_managed INTEGER NOT NULL DEFAULT 0,
      legacy_identity INTEGER NOT NULL DEFAULT 0,
      UNIQUE(owner_user_id, name)
    ) STRICT`);
    db.exec(`INSERT INTO clusters_v2 (cluster_id, owner_user_id, name, received_at, last_seen_at, payload, source_name, status, account_count, name_managed, legacy_identity)
      SELECT cluster_id, COALESCE(owner_user_id, 'admin'), name, received_at, last_seen_at, payload, source_name, status, account_count, name_managed, legacy_identity FROM clusters`);
    db.exec("DROP TABLE clusters");
    db.exec("ALTER TABLE clusters_v2 RENAME TO clusters");
    db.exec("COMMIT");
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
}
db.exec(`CREATE INDEX IF NOT EXISTS clusters_owner_status_idx ON clusters(owner_user_id, status, name COLLATE NOCASE);
  CREATE INDEX IF NOT EXISTS clusters_owner_source_idx ON clusters(owner_user_id, source_name);
  CREATE TABLE IF NOT EXISTS revoked_clusters (
    cluster_id TEXT PRIMARY KEY,
    owner_user_id TEXT NOT NULL DEFAULT 'admin',
    source_name TEXT NOT NULL DEFAULT '',
    revoked_at TEXT NOT NULL
  ) STRICT`);
const revokedColumns = new Set(db.prepare("PRAGMA table_info(revoked_clusters)").all().map((column) => column.name));
if (!revokedColumns.has("owner_user_id")) db.exec("ALTER TABLE revoked_clusters ADD COLUMN owner_user_id TEXT NOT NULL DEFAULT 'admin'");

const getApprovedClusters = db.prepare("SELECT name, cluster_id AS id, legacy_identity AS legacyIdentity, received_at AS receivedAt, last_seen_at AS lastSeenAt, account_count AS accountCount, payload FROM clusters WHERE owner_user_id = ? AND status = 'approved' ORDER BY name COLLATE NOCASE");
const getPendingClusters = db.prepare("SELECT name, cluster_id AS id, source_name AS sourceName, status, received_at AS receivedAt, last_seen_at AS lastSeenAt, account_count AS accountCount FROM clusters WHERE owner_user_id = ? AND status = 'pending' ORDER BY received_at DESC, name COLLATE NOCASE");
const getClusterById = db.prepare("SELECT name, cluster_id AS id, owner_user_id AS ownerUserId, source_name AS sourceName, status, received_at AS receivedAt, last_seen_at AS lastSeenAt, account_count AS accountCount, name_managed AS nameManaged, legacy_identity AS legacyIdentity, payload FROM clusters WHERE cluster_id = ? AND owner_user_id = ?");
const getClusterByIdAny = db.prepare("SELECT cluster_id AS id, owner_user_id AS ownerUserId FROM clusters WHERE cluster_id = ?");
const getClustersBySourceName = db.prepare("SELECT name, cluster_id AS id, source_name AS sourceName, status, received_at AS receivedAt, last_seen_at AS lastSeenAt, account_count AS accountCount, name_managed AS nameManaged, legacy_identity AS legacyIdentity, payload FROM clusters WHERE owner_user_id = ? AND source_name = ?");
const adoptLegacyCluster = db.prepare("UPDATE clusters SET cluster_id = ?, source_name = ?, received_at = ?, last_seen_at = ?, account_count = ?, payload = ?, legacy_identity = 0 WHERE owner_user_id = ? AND name = ? AND legacy_identity = 1");
const adoptLegacyHeartbeat = db.prepare("UPDATE clusters SET cluster_id = ?, source_name = ?, last_seen_at = ?, legacy_identity = 0 WHERE owner_user_id = ? AND name = ? AND legacy_identity = 1");
const insertCluster = db.prepare("INSERT INTO clusters (owner_user_id, name, received_at, last_seen_at, payload, cluster_id, source_name, status, account_count, name_managed) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)");
const updateApprovedCluster = db.prepare("UPDATE clusters SET name = ?, source_name = ?, received_at = ?, last_seen_at = ?, account_count = ?, payload = ? WHERE cluster_id = ? AND owner_user_id = ?");
const updatePendingCluster = db.prepare("UPDATE clusters SET source_name = ?, received_at = ?, last_seen_at = ?, account_count = ? WHERE cluster_id = ? AND owner_user_id = ?");
const updateClusterHeartbeat = db.prepare("UPDATE clusters SET last_seen_at = ? WHERE cluster_id = ? AND owner_user_id = ?");
const approveCluster = db.prepare("UPDATE clusters SET status = 'approved' WHERE cluster_id = ? AND owner_user_id = ? AND status = 'pending'");
const renameCluster = db.prepare("UPDATE clusters SET name = ?, name_managed = 1 WHERE cluster_id = ? AND owner_user_id = ?");
const clusterNameExists = db.prepare("SELECT 1 AS found FROM clusters WHERE owner_user_id = ? AND name = ? AND cluster_id != ? LIMIT 1");
const clusterNameExistsAny = db.prepare("SELECT 1 AS found FROM clusters WHERE owner_user_id = ? AND name = ? LIMIT 1");
const clusterIdExists = db.prepare("SELECT 1 AS found FROM clusters WHERE cluster_id = ? LIMIT 1");
const insertManualCluster = db.prepare("INSERT INTO clusters (owner_user_id, name, received_at, last_seen_at, payload, cluster_id, source_name, status, account_count, name_managed) VALUES (?, ?, '', NULL, '{}', ?, '', 'pending', 0, 1)");
const recordRevocation = db.prepare("INSERT INTO revoked_clusters (cluster_id, owner_user_id, source_name, revoked_at) VALUES (?, ?, ?, ?) ON CONFLICT(cluster_id) DO UPDATE SET owner_user_id=excluded.owner_user_id, source_name=excluded.source_name, revoked_at=excluded.revoked_at");
const isRevokedId = db.prepare("SELECT 1 AS found FROM revoked_clusters WHERE cluster_id = ? LIMIT 1");
const isRevokedSource = db.prepare("SELECT 1 AS found FROM revoked_clusters WHERE owner_user_id = ? AND source_name = ? AND source_name != '' LIMIT 1");
const deleteCluster = db.prepare("DELETE FROM clusters WHERE cluster_id = ? AND owner_user_id = ?");
const deleteClustersByUser = db.prepare("DELETE FROM clusters WHERE owner_user_id = ?");
const deleteRevokedByUser = db.prepare("DELETE FROM revoked_clusters WHERE owner_user_id = ?");
const countClustersByUser = db.prepare("SELECT owner_user_id AS ownerUserId, COUNT(*) AS cnt FROM clusters GROUP BY owner_user_id");

const UPLOADS_DIR = path.join(DATA_DIR, "uploads");
const planner = require("./lib/planner");
const clusterShares = require("./lib/cluster-shares")(db);
function getAccessibleApprovedClusters(userId = usersStore.ADMIN_USER_ID) {
  const counts = clusterShares.shareCountsByOwner(userId);
  const owned = getApprovedClusters.all(userId).map((row) => ({
    ...row,
    shared: false,
    sharedBy: null,
    shareCount: counts.get(row.id) || 0,
  }));
  const shared = clusterShares.getSharedApprovedClustersForUser(userId).map((row) => ({
    ...row,
    shareCount: 0,
  }));
  return [...owned, ...shared];
}
const rewardPlanner = require("./lib/planner-store")(db, (userId = usersStore.ADMIN_USER_ID) => getAccessibleApprovedClusters(userId), { uploadsDir: UPLOADS_DIR });

function validClusterId(value) {
  return /^[A-Za-z0-9_-]{8,120}$/.test(String(value || ""));
}

function normalizedClusterName(value) {
  const name = String(value || "").trim().slice(0, 120);
  return name || "";
}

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
function resolveApiUser(req) {
  const match = String(req.headers.authorization || "").match(/^Bearer\s+(.+)$/i);
  if (!match) return null;
  return usersStore.findByIngestToken(match[1]);
}
function invalidateUserSessions(userId) {
  for (const [token, session] of sessions) {
    if (session.userId === userId) sessions.delete(token);
  }
}
function requestCookie(req, name) {
  const prefix = `${name}=`;
  const value = String(req.headers.cookie || "").split(";").map((part) => part.trim()).find((part) => part.startsWith(prefix));
  return value ? value.slice(prefix.length) : "";
}
function webSession(req) {
  const ssoUser = String(req.headers["x-authentik-username"] || "").trim();
  if (ssoUser) {
    const groups = String(req.headers["x-authentik-groups"] || "")
      .split("|")
      .map((g) => g.trim().toLowerCase())
      .filter(Boolean);
    const isSsoAdmin = groups.includes("authentik admins");
    const user = usersStore.findOrProvisionSsoUser({ username: ssoUser, isAdmin: isSsoAdmin });
    if (user) {
      return { token: "sso", userId: user.id, username: user.username, role: user.role, expiresAt: Date.now() + 86400_000, sso: true };
    }
    return null;
  }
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
function checkRateLimit(bucketKey, maxRequests, windowMs) {
  const now = Date.now();
  if (calcRateBuckets.size > 5000) {
    for (const [k, v] of calcRateBuckets) { if (v.resetAt <= now) calcRateBuckets.delete(k); }
  }
  let entry = calcRateBuckets.get(bucketKey);
  if (!entry || entry.resetAt <= now) {
    entry = { count: 0, resetAt: now + windowMs };
    calcRateBuckets.set(bucketKey, entry);
  }
  entry.count += 1;
  if (entry.count > maxRequests) {
    return { limited: true, retryAfterSec: Math.max(1, Math.ceil((entry.resetAt - now) / 1000)) };
  }
  return { limited: false, retryAfterSec: 0 };
}
function signCalcToken(payload) {
  const encoded = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  const sig = crypto.createHmac("sha256", CALC_SECRET).update(encoded).digest("base64url");
  return `${encoded}.${sig}`;
}
function verifyCalcToken(token) {
  if (typeof token !== "string" || !token.includes(".")) return null;
  const [encoded, sig] = token.split(".");
  if (!encoded || !sig) return null;
  const expected = crypto.createHmac("sha256", CALC_SECRET).update(encoded).digest("base64url");
  if (!safeEqual(sig, expected)) return null;
  try {
    const payload = JSON.parse(Buffer.from(encoded, "base64url").toString("utf8"));
    if (!payload || typeof payload.exp !== "number" || payload.exp <= Date.now()) return null;
    return payload;
  } catch { return null; }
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
function dashboardData(ownerUserId) {
  const now = Date.now();
  const clusters = getAccessibleApprovedClusters(ownerUserId).map((row) => {
    const payload = sanitizePayloadForClient(JSON.parse(row.payload || "{}"));
    const lastSeenAt = row.lastSeenAt || row.receivedAt;
    const age = now - Date.parse(lastSeenAt || "");
    return { ...row, payload, online: Number.isFinite(age) && age < CLUSTER_OFFLINE_MS, lastSeenAt, lastSeenMinutes: Number.isFinite(age) ? Math.max(0, Math.floor(age / 60_000)) : null };
  });
  const pendingClusters = getPendingClusters.all(ownerUserId);
  const accounts = clusters.flatMap((cluster) => (cluster.payload.accounts || []).map((account) => ({ ...account, cluster: cluster.name, clusterId: cluster.id, clusterOnline: cluster.online })));
  const points = accounts.reduce((sum, account) => sum + (Number(account.lastPoints) || 0), 0);
  const statusCounts = { success: 0, error: 0, running: 0, other: 0 };
  for (const account of accounts) {
    const status = String(account.status || "").toLowerCase();
    if (/running|started|in.progress/.test(status)) statusCounts.running++;
    else if (/error|fail/.test(status) || (account.lastError && !/success|complete/.test(String(account.lastOutcome || "").toLowerCase()))) statusCounts.error++;
    else if (/success|complete/.test(status) || /success|complete/.test(String(account.lastOutcome || "").toLowerCase())) statusCounts.success++;
    else statusCounts.other++;
  }
  const dayKey = (at, resetHour = 8) => {
    const parsed = Date.parse(at);
    return new Date((Number.isFinite(parsed) ? parsed : now) - Number(resetHour) * 3600_000).toISOString().slice(0, 10);
  };
  const shiftDay = (day, offset) => { const date = new Date(`${day}T12:00:00.000Z`); date.setUTCDate(date.getUTCDate() + offset); return date.toISOString().slice(0, 10); };
  const historyByCluster = new Map(clusters.map((cluster) => [cluster.id, new Map(Object.entries(cluster.payload.activityDays || {}).map(([email, days]) => [email.trim().toLowerCase(), Array.isArray(days) ? [...days].sort((a, b) => String(b.day || "").localeCompare(String(a.day || ""))) : []]))]));
  const dayEntries = (cluster, email) => historyByCluster.get(cluster.id)?.get(String(email || "").trim().toLowerCase()) || [];
  let todayGains = 0;
  let yesterdayGains = 0;
  const currentDays = clusters.map((cluster) => cluster.payload.rewardsDayKey || dayKey(cluster.receivedAt || new Date(now).toISOString(), cluster.payload.activityResetHourUtc ?? 8));
  const today = currentDays.sort().at(-1) || dayKey(new Date(now).toISOString());
  for (const cluster of clusters) {
    const clusterToday = cluster.payload.rewardsDayKey || dayKey(cluster.receivedAt || new Date(now).toISOString(), cluster.payload.activityResetHourUtc ?? 8);
    for (const account of cluster.payload.accounts || []) {
      for (const entry of dayEntries(cluster, account.email)) {
        if (entry.day === clusterToday) todayGains += Number(entry.points?.gained) || 0;
        if (entry.day === shiftDay(clusterToday, -1)) yesterdayGains += Number(entry.points?.gained) || 0;
      }
    }
  }
  const pointHistory = [];
  for (let ago = 29; ago >= 0; ago--) {
    const day = shiftDay(today, -ago);
    let dailyPoints = 0;
    let hasHistory = false;
    for (const cluster of clusters) {
      const clusterToday = cluster.payload.rewardsDayKey || dayKey(cluster.receivedAt, cluster.payload.activityResetHourUtc ?? 8);
      for (const account of cluster.payload.accounts || []) {
        const entry = dayEntries(cluster, account.email).find((row) => row.day <= day && row.points?.balanceEnd != null);
        const balance = entry?.points?.balanceEnd == null ? NaN : Number(entry.points.balanceEnd);
        if (Number.isFinite(balance)) { dailyPoints += balance; hasHistory = true; }
        else if (!entry && day === clusterToday && account.lastPoints != null && Number.isFinite(Number(account.lastPoints))) { dailyPoints += Number(account.lastPoints); hasHistory = true; }
      }
    }
    pointHistory.push({ day, points: hasHistory ? dailyPoints : null });
  }
  return {
    clusters, pendingClusters, accounts, pointHistory,
    totals: {
      clusters: clusters.length, pending: pendingClusters.length, online: clusters.filter((cluster) => cluster.online).length,
      offline: clusters.filter((cluster) => !cluster.online).length, accounts: accounts.length, points,
      todayGains, yesterdayGains, statusCounts,
    },
  };
}

function receiveClusterSnapshot(ownerUserId, body, receivedAt) {
  const sourceName = normalizedClusterName(body.clusterName);
  if (!sourceName) return { status: 400, body: { error: "clusterName is required." } };
  if (!Array.isArray(body.accounts)) return { status: 400, body: { error: "accounts must be an array." } };
  const requestedId = String(body.clusterId || "").trim();
  if (requestedId && !validClusterId(requestedId)) return { status: 400, body: { error: "clusterId must be 8–120 letters, numbers, underscores, or hyphens." } };

  let clusterId = requestedId;
  if (clusterId) {
    const existingAny = getClusterByIdAny.get(clusterId);
    if (existingAny && existingAny.ownerUserId !== ownerUserId) {
      return { status: 409, body: { error: "This cluster ID is already registered to another account. Use a new cluster ID." } };
    }
  }
  let row = clusterId ? getClusterById.get(clusterId, ownerUserId) : null;
  if ((clusterId && isRevokedId.get(clusterId)) || (!requestedId && isRevokedSource.get(ownerUserId, sourceName))) {
    return { status: 410, body: { error: "This cluster was removed by an administrator. Register it again with a new cluster ID." } };
  }

  if (!row) {
    const candidates = getClustersBySourceName.all(ownerUserId, sourceName);
    if (candidates.length > 1) {
      return { status: 409, body: { error: "More than one cluster uses this name. Set a stable cluster ID in the sender configuration." } };
    }
    if (candidates.length === 1) {
      row = candidates[0];
      clusterId = row.id || requestedId || row.name || crypto.randomUUID();
      if (row.id && requestedId && row.id !== requestedId && !row.legacyIdentity) {
        return { status: 409, body: { error: "This cluster name is linked to a different cluster ID. Reuse the existing ID or register a separate cluster." } };
      }
      if (row.legacyIdentity && requestedId) clusterId = requestedId;
    }
  }

  if (!clusterId) clusterId = crypto.randomUUID();
  if (isRevokedId.get(clusterId)) {
    return { status: 410, body: { error: "This cluster ID was removed by an administrator. Register it again with a new cluster ID." } };
  }

  const serialized = JSON.stringify({ ...body, clusterId, clusterName: sourceName, sentAt: body.sentAt || new Date().toISOString() });
  const accountCount = body.accounts.length;

  if (row?.legacyIdentity && requestedId) {
    adoptLegacyCluster.run(clusterId, sourceName, receivedAt, receivedAt, accountCount, serialized, ownerUserId, row.name);
    row = getClusterById.get(clusterId, ownerUserId);
  }

  row = getClusterById.get(clusterId, ownerUserId) || row;
  if (row) {
    if (row.status === "pending") {
      updatePendingCluster.run(sourceName, receivedAt, receivedAt, accountCount, clusterId, ownerUserId);
      return { status: 202, body: { ok: true, approvalRequired: true, clusterName: row.name, accounts: accountCount } };
    }
    const displayName = row.nameManaged ? row.name : sourceName;
    updateApprovedCluster.run(displayName, sourceName, receivedAt, receivedAt, accountCount, serialized, clusterId, ownerUserId);
    return { status: 200, body: { ok: true, receivedAt, clusterId, clusterName: displayName, accounts: accountCount } };
  }

  insertCluster.run(ownerUserId, sourceName, receivedAt, receivedAt, "{}", clusterId, sourceName, "pending", accountCount, 0);
  return { status: 202, body: { ok: true, approvalRequired: true, clusterId, clusterName: sourceName, accounts: accountCount } };
}

function receiveClusterHeartbeat(ownerUserId, body, receivedAt) {
  const clusterId = String(body.clusterId || "").trim();
  const sourceName = normalizedClusterName(body.clusterName);
  if (!clusterId || !validClusterId(clusterId)) return { status: 400, body: { error: "A valid clusterId is required." } };
  if (isRevokedId.get(clusterId)) return { status: 410, body: { error: "This cluster ID was revoked. Register the cluster again with a new ID." } };

  let row = getClusterById.get(clusterId, ownerUserId);
  if (!row && sourceName) {
    const candidates = getClustersBySourceName.all(ownerUserId, sourceName);
    if (candidates.length > 1) return { status: 409, body: { error: "More than one cluster uses this name. Send a full snapshot to link its stable ID." } };
    if (candidates.length === 1 && candidates[0].legacyIdentity && !clusterIdExists.get(clusterId)) {
      row = candidates[0];
      adoptLegacyHeartbeat.run(clusterId, sourceName, receivedAt, ownerUserId, row.name);
      row = getClusterById.get(clusterId, ownerUserId);
    }
  }
  if (!row) return { status: 404, body: { error: "Cluster is not registered yet. Send a full snapshot first." } };
  updateClusterHeartbeat.run(receivedAt, clusterId, ownerUserId);
  return { status: 200, body: { ok: true, clusterId, lastSeenAt: receivedAt, approvalRequired: row.status === "pending" } };
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, "http://localhost");
  const { pathname } = url;
  if (pathname === "/api/health" && req.method === "GET") return json(res, 200, { ok: true });
  if (pathname === "/api/ping" && req.method === "POST") {
    const apiUser = resolveApiUser(req);
    if (!apiUser) return json(res, 401, { error: "Invalid API token." });
    try {
      const result = receiveClusterHeartbeat(apiUser.id, await readBody(req, 4096), new Date().toISOString());
      return json(res, result.status, result.body);
    } catch (error) { return json(res, 400, { error: error.message }); }
  }
  if (pathname === "/api/login" && req.method === "POST") {
    if (!sameOrigin(req)) return json(res, 403, { error: "Login request origin was rejected." });
    if (loginBlocked(req)) return json(res, 429, { error: "Too many login attempts. Try again in 15 minutes." });
    try {
      const body = await readBody(req, 4096);
      const user = usersStore.authenticate(body.username, body.password);
      recordLoginFailure(req, Boolean(user));
      if (!user) return json(res, 401, { error: "Username or password is incorrect." });
      for (const [token, session] of sessions) {
        if (session.expiresAt <= Date.now()) sessions.delete(token);
      }
      while (sessions.size >= 200) sessions.delete(sessions.keys().next().value);
      const sessionToken = crypto.randomBytes(32).toString("hex");
      const expiresAt = Date.now() + SESSION_TTL_MS;
      sessions.set(sessionToken, { userId: user.id, username: user.username, role: user.role, expiresAt });
      setSessionCookie(res, sessionToken);
      return json(res, 200, { ok: true, userId: user.id, username: user.username, role: user.role, expiresAt });
    } catch (error) { return json(res, 400, { error: error.message }); }
  }
  if (pathname === "/api/session" && req.method === "GET") {
    const session = webSession(req);
    if (!session) return json(res, 401, { authenticated: false });
    const fresh = usersStore.findById(session.userId);
    if (!fresh) {
      sessions.delete(session.token);
      clearSessionCookie(res);
      return json(res, 401, { authenticated: false });
    }
    return json(res, 200, {
      authenticated: true,
      userId: fresh.id,
      username: fresh.username,
      role: fresh.role,
      ingestToken: fresh.ingestToken,
      expiresAt: session.expiresAt,
    });
  }
  if (pathname === "/api/logout" && req.method === "POST") {
    if (!sameOrigin(req)) return json(res, 403, { error: "Logout request origin was rejected." });
    const session = webSession(req);
    if (session && !session.sso) sessions.delete(session.token);
    clearSessionCookie(res);
    const ssoLogoutUrl = String(req.headers["x-authentik-username"] || "").trim()
      ? "/outpost.goauthentik.io/sign_out"
      : null;
    return json(res, 200, { ok: true, ssoLogoutUrl });
  }
  if ((pathname === "/api/test" || pathname === "/api/ingest") && req.method === "POST") {
    const apiUser = resolveApiUser(req);
    if (!apiUser) return json(res, 401, { error: "Invalid API token." });
    try {
      const body = await readBody(req);
      if (pathname === "/api/test") return json(res, 200, { ok: true, message: `Connection and API token verified (${apiUser.username}).` });
      const receivedAt = new Date().toISOString();
      const result = receiveClusterSnapshot(apiUser.id, body, receivedAt);
      return json(res, result.status, result.body);
    } catch (error) { return json(res, 400, { error: error.message }); }
  }
  if (pathname === "/api/public/challenge" && req.method === "GET") {
    const ip = loginKey(req);
    const rl = checkRateLimit(`ch:${ip}`, 20, 60 * 1000);
    if (rl.limited) {
      res.setHeader("Retry-After", String(rl.retryAfterSec));
      return json(res, 429, { error: "Quá nhiều yêu cầu. Vui lòng thử lại sau vài giây." });
    }
    const a = crypto.randomInt(2, 16);
    const b = crypto.randomInt(2, 16);
    const nonce = crypto.randomBytes(8).toString("hex");
    const token = signCalcToken({ kind: "challenge", ans: a + b, ip, nonce, exp: Date.now() + 10 * 60 * 1000 });
    return json(res, 200, { question: `${a} + ${b} = ?`, token });
  }
  if (pathname === "/api/public/verify" && req.method === "POST") {
    if (!sameOrigin(req)) return json(res, 403, { error: "Request origin was rejected." });
    const ip = loginKey(req);
    const rl = checkRateLimit(`vf:${ip}`, 20, 60 * 1000);
    if (rl.limited) {
      res.setHeader("Retry-After", String(rl.retryAfterSec));
      return json(res, 429, { error: "Quá nhiều lần thử. Vui lòng chờ vài giây." });
    }
    try {
      const body = await readBody(req, 4096);
      const payload = verifyCalcToken(body.token);
      if (!payload || payload.kind !== "challenge" || payload.ip !== ip) {
        return json(res, 400, { error: "Mã xác minh đã hết hạn. Vui lòng lấy câu hỏi mới." });
      }
      const now = Date.now();
      for (const [k, exp] of usedChallengeNonces) { if (exp <= now) usedChallengeNonces.delete(k); }
      if (usedChallengeNonces.has(payload.nonce)) {
        return json(res, 400, { error: "Mã xác minh đã được sử dụng. Vui lòng lấy câu hỏi mới." });
      }
      if (Number(body.answer) !== payload.ans) {
        return json(res, 400, { error: "Kết quả chưa đúng. Vui lòng thử lại." });
      }
      usedChallengeNonces.set(payload.nonce, payload.exp);
      const expiresAt = now + 20 * 60 * 1000;
      const passToken = signCalcToken({ kind: "pass", ip, exp: expiresAt });
      return json(res, 200, { ok: true, passToken, expiresAt });
    } catch (error) { return json(res, 400, { error: error.message }); }
  }
  if (pathname === "/api/public/calculate" && req.method === "POST") {
    if (!sameOrigin(req)) return json(res, 403, { error: "Request origin was rejected." });
    const ip = loginKey(req);
    const rl = checkRateLimit(`calc:${ip}`, 25, 60 * 1000);
    if (rl.limited) {
      res.setHeader("Retry-After", String(rl.retryAfterSec));
      return json(res, 429, { error: "Quá nhiều yêu cầu tính toán. Vui lòng thử lại sau vài giây." });
    }
    try {
      const body = await readBody(req, 64 * 1024);
      const passToken = body.passToken || String(req.headers["x-calc-pass"] || "");
      const pass = verifyCalcToken(passToken);
      if (!pass || pass.kind !== "pass" || pass.ip !== ip) {
        return json(res, 403, { error: "Vui lòng hoàn thành xác minh chống spam trước khi tính toán.", requireVerify: true });
      }
      if (!Array.isArray(body.wallets) || body.wallets.length > 200) {
        return json(res, 400, { error: "Danh sách tài khoản tối đa 200 mục." });
      }
      const wallets = body.wallets.map((item, idx) => {
        const raw = item?.balance;
        const balance = (typeof raw === "number" || (typeof raw === "string" && raw.trim() !== "")) &&
          Number.isFinite(Number(raw)) && Number(raw) >= 0 ? Number(raw) : null;
        return {
          id: String(idx),
          name: String(item?.name || "").trim().slice(0, 80) || `Account ${idx + 1}`,
          clusterName: "",
          selected: true,
          balance,
        };
      });
      return json(res, 200, planner.analyze(wallets, body.config || {}));
    } catch (error) { return json(res, 400, { error: error.message }); }
  }
  const loginFiles = new Set(["/login", "/login.css", "/login.js"]);
  const publicFiles = new Set(["/caculate", "/calculate", "/caculate.js", "/app.css", "/i18n.js", "/icons.js", "/favicon.svg"]);
  const currentSession = webSession(req);
  if (loginFiles.has(pathname)) {
    if (currentSession) {
      res.writeHead(302, { ...securityHeaders(), Location: "/", "Cache-Control": "no-store" });
      return res.end();
    }
  } else if (!publicFiles.has(pathname) && !currentSession) {
    if (pathname.startsWith("/api/")) return json(res, 401, { error: "Login required." });
    res.writeHead(302, { ...securityHeaders(), Location: "/login", "Cache-Control": "no-store" });
    return res.end();
  }
  const userId = currentSession?.userId || usersStore.ADMIN_USER_ID;
  const userPlanner = rewardPlanner.forUser(userId);

  if (pathname === "/api/account/password" && req.method === "POST") {
    if (!sameOrigin(req)) return json(res, 403, { error: "Request origin was rejected." });
    try {
      const body = await readBody(req, 4096);
      return json(res, 200, usersStore.changePassword(userId, { currentPassword: body.currentPassword, newPassword: body.newPassword }));
    } catch (error) { return json(res, 400, { error: error.message }); }
  }
  if (pathname === "/api/account/ingest-token/regenerate" && req.method === "POST") {
    if (!sameOrigin(req)) return json(res, 403, { error: "Request origin was rejected." });
    try {
      const updated = usersStore.regenerateIngestToken(userId);
      return json(res, 200, { ok: true, ingestToken: updated.ingestToken });
    } catch (error) { return json(res, 400, { error: error.message }); }
  }
  if (pathname.startsWith("/api/users")) {
    const actor = usersStore.findById(userId);
    if (!actor || actor.role !== "admin") return json(res, 403, { error: "Admin access required." });
    try {
      if (pathname === "/api/users" && req.method === "GET") {
        const counts = new Map(countClustersByUser.all().map((row) => [row.ownerUserId, row.cnt]));
        const users = usersStore.listUsers().map((u) => ({ ...u, clusterCount: counts.get(u.id) || 0 }));
        return json(res, 200, { users });
      }
      if (!sameOrigin(req)) return json(res, 403, { error: "Request origin was rejected." });
      if (pathname === "/api/users" && req.method === "POST") {
        const body = await readBody(req, 4096);
        const created = usersStore.createUser(body);
        return json(res, 201, { ok: true, user: created });
      }
      const userPassMatch = pathname.match(/^\/api\/users\/([^/]+)\/password$/);
      if (userPassMatch && req.method === "PATCH") {
        const body = await readBody(req, 4096);
        return json(res, 200, usersStore.changePassword(decodeURIComponent(userPassMatch[1]), { newPassword: body.newPassword, force: true }));
      }
      const userDelMatch = pathname.match(/^\/api\/users\/([^/]+)$/);
      if (userDelMatch && req.method === "DELETE") {
        const targetId = decodeURIComponent(userDelMatch[1]);
        const result = usersStore.deleteUser(targetId, userId);
        rewardPlanner.forUser(targetId).deleteUserData();
        clusterShares.deleteByUser(targetId);
        deleteClustersByUser.run(targetId);
        deleteRevokedByUser.run(targetId);
        invalidateUserSessions(targetId);
        return json(res, 200, result);
      }
      return json(res, 404, { error: "Route not found." });
    } catch (error) { return json(res, 400, { error: error.message }); }
  }
  if (pathname.startsWith("/api/reward-plan")) {
    try {
      const groupId = url.searchParams.get("groupId") || null;
      if (pathname === "/api/reward-plan" && req.method === "GET") return json(res, 200, userPlanner.view(groupId));
      if (pathname === "/api/reward-plan/report" && req.method === "GET") return json(res, 200, await userPlanner.analyze(groupId));
      if (pathname === "/api/reward-plan/summary" && req.method === "GET") return json(res, 200, await userPlanner.analyzeAllSummary());
      if (pathname === "/api/reward-plan/groups" && req.method === "GET") return json(res, 200, { groups: userPlanner.listGroups() });
      if (pathname === "/api/reward-plan/redemptions" && req.method === "GET") return json(res, 200, { redemptions: userPlanner.listRedemptions(groupId) });
      const grpMatch = pathname.match(/^\/api\/reward-plan\/groups\/([^/]+)$/);
      const rdmMatch = pathname.match(/^\/api\/reward-plan\/redemptions\/([^/]+)$/);
      if (["PUT", "POST", "PATCH", "DELETE"].includes(req.method)) {
        if (!sameOrigin(req)) return json(res, 403, { error: "Request origin was rejected." });
        if (grpMatch && req.method === "DELETE") {
          return json(res, 200, userPlanner.deleteGroup(decodeURIComponent(grpMatch[1])));
        }
        if (rdmMatch && req.method === "DELETE") {
          return json(res, 200, userPlanner.deleteRedemption(decodeURIComponent(rdmMatch[1])));
        }
        const maxBytes = (pathname === "/api/reward-plan/groups" || grpMatch) ? 8 * 1024 * 1024 : 256 * 1024;
        const body = await readBody(req, maxBytes);
        if (pathname === "/api/reward-plan/groups" && req.method === "POST") return json(res, 201, userPlanner.createGroup(body));
        if (grpMatch && req.method === "PATCH") return json(res, 200, userPlanner.updateGroup(decodeURIComponent(grpMatch[1]), body));
        if (pathname === "/api/reward-plan" && req.method === "PUT") return json(res, 200, userPlanner.configure(body, groupId));
        if (pathname === "/api/reward-plan/values" && req.method === "PUT") return json(res, 200, userPlanner.saveRewardValues(body, groupId));
        if (pathname === "/api/reward-plan/redemptions" && req.method === "POST") return json(res, 201, userPlanner.createRedemption(body, groupId));
        if (rdmMatch && req.method === "PATCH") return json(res, 200, userPlanner.updateRedemption(decodeURIComponent(rdmMatch[1]), body));
      }
      return json(res, 404, { error: "Route not found." });
    } catch (error) { return json(res, 400, { error: error.message }); }
  }
  if (pathname.startsWith("/api/wishlist")) {
    try {
      const groupId = url.searchParams.get("groupId") || null;
      const imgMatch = pathname.match(/^\/api\/wishlist\/images\/([a-zA-Z0-9_-]+\.(?:png|jpg|webp|gif))$/);
      if (imgMatch && req.method === "GET") {
        if (!userPlanner.ownsImageFile(imgMatch[1])) return json(res, 404, { error: "Image not found." });
        const filePath = path.join(UPLOADS_DIR, imgMatch[1]);
        return fs.readFile(filePath, (err, content) => {
          if (err) return json(res, 404, { error: "Image not found." });
          const ext = path.extname(imgMatch[1]).toLowerCase();
          const mime = ext === ".png" ? "image/png" : ext === ".webp" ? "image/webp" : ext === ".gif" ? "image/gif" : "image/jpeg";
          res.writeHead(200, { ...securityHeaders(), "Content-Type": mime, "Cache-Control": "private, max-age=86400", "Content-Length": content.length });
          res.end(content);
        });
      }
      if (pathname === "/api/wishlist" && req.method === "GET") return json(res, 200, { items: userPlanner.listWishlist(groupId) });
      const itemMatch = pathname.match(/^\/api\/wishlist\/([^/]+)$/);
      if (["POST", "PATCH", "DELETE"].includes(req.method)) {
        if (!sameOrigin(req)) return json(res, 403, { error: "Request origin was rejected." });
        if (itemMatch && req.method === "DELETE") {
          return json(res, 200, userPlanner.deleteWishlistItem(decodeURIComponent(itemMatch[1])));
        }
        const body = await readBody(req, 8 * 1024 * 1024);
        if (pathname === "/api/wishlist" && req.method === "POST") return json(res, 201, userPlanner.createWishlistItem(body, groupId));
        if (itemMatch && req.method === "PATCH") return json(res, 200, userPlanner.updateWishlistItem(decodeURIComponent(itemMatch[1]), body));
      }
      return json(res, 404, { error: "Route not found." });
    } catch (error) { return json(res, 400, { error: error.message }); }
  }
  if (pathname === "/api/shareable-users" && req.method === "GET") {
    const users = usersStore.listUsers()
      .filter((u) => u.id !== userId)
      .map((u) => ({ id: u.id, username: u.username }));
    return json(res, 200, { users });
  }
  const shareDeleteMatch = pathname.match(/^\/api\/clusters\/([^/]+)\/shares\/([^/]+)$/);
  if (shareDeleteMatch && req.method === "DELETE") {
    if (!sameOrigin(req)) return json(res, 403, { error: "Request origin was rejected." });
    let clusterId;
    let targetUserId;
    try {
      clusterId = decodeURIComponent(shareDeleteMatch[1]);
      targetUserId = decodeURIComponent(shareDeleteMatch[2]);
    } catch { return json(res, 400, { error: "Invalid parameter." }); }
    const owned = getClusterById.get(clusterId, userId);
    if (!owned) return json(res, 404, { error: "Cluster not found." });
    const shares = clusterShares.revokeShare(clusterId, userId, targetUserId);
    return json(res, 200, { ok: true, shares });
  }
  const shareListMatch = pathname.match(/^\/api\/clusters\/([^/]+)\/shares$/);
  if (shareListMatch && (req.method === "GET" || req.method === "PUT")) {
    let clusterId;
    try { clusterId = decodeURIComponent(shareListMatch[1]); }
    catch { return json(res, 400, { error: "Invalid cluster ID." }); }
    const owned = getClusterById.get(clusterId, userId);
    if (!owned) return json(res, 404, { error: "Cluster not found." });
    if (req.method === "GET") {
      return json(res, 200, { shares: clusterShares.listSharesForCluster(clusterId, userId) });
    }
    if (!sameOrigin(req)) return json(res, 403, { error: "Request origin was rejected." });
    try {
      const body = await readBody(req, 32 * 1024);
      const targetUserId = String(body.targetUserId || "").trim();
      const targetUser = usersStore.findById(targetUserId);
      if (!targetUser) return json(res, 404, { error: "Không tìm thấy người dùng được chia sẻ." });
      const shares = clusterShares.upsertShare({
        clusterId,
        ownerUserId: userId,
        targetUserId,
        shareAll: Boolean(body.shareAll),
        sharedEmails: Array.isArray(body.sharedEmails) ? body.sharedEmails : [],
      });
      return json(res, 200, { ok: true, shares });
    } catch (error) { return json(res, 400, { error: error.message }); }
  }
  if (pathname === "/api/clusters" && req.method === "POST") {
    if (!sameOrigin(req)) return json(res, 403, { error: "Request origin was rejected." });
    try {
      const body = await readBody(req, 4096);
      const name = normalizedClusterName(body.name);
      const clusterId = String(body.clusterId || crypto.randomUUID()).trim();
      if (!name) return json(res, 400, { error: "Enter a cluster name." });
      if (!validClusterId(clusterId)) return json(res, 400, { error: "Cluster ID must be 8–120 letters, numbers, underscores, or hyphens." });
      if (clusterNameExistsAny.get(userId, name)) return json(res, 409, { error: "A cluster with that name already exists." });
      if (clusterIdExists.get(clusterId) || isRevokedId.get(clusterId)) return json(res, 409, { error: "That cluster ID is already in use." });
      insertManualCluster.run(userId, name, clusterId);
      return json(res, 201, { ok: true, cluster: { id: clusterId, name, status: "pending", accountCount: 0 } });
    } catch (error) { return json(res, 400, { error: error.message }); }
  }
  const clusterRoute = pathname.match(/^\/api\/clusters\/([^/]+)(?:\/(approve))?$/);
  if (clusterRoute && ["PATCH", "DELETE", "POST"].includes(req.method)) {
    if (!sameOrigin(req)) return json(res, 403, { error: "Request origin was rejected." });
    let clusterId;
    try { clusterId = decodeURIComponent(clusterRoute[1]); }
    catch { return json(res, 400, { error: "Invalid cluster ID." }); }
    const action = clusterRoute[2];
    if (action === "approve" && req.method === "POST") {
      const changed = approveCluster.run(clusterId, userId).changes;
      if (!changed) return getClusterById.get(clusterId, userId)
        ? json(res, 409, { error: "This cluster has already been reviewed." })
        : json(res, 404, { error: "Cluster not found." });
      return json(res, 200, { ok: true, status: "approved" });
    }
    if (action) return json(res, 404, { error: "Route not found." });
    const current = getClusterById.get(clusterId, userId);
    if (!current) return json(res, 404, { error: "Cluster not found." });
    if (req.method === "PATCH") {
      try {
        const body = await readBody(req, 4096);
        const name = normalizedClusterName(body.name);
        if (!name) return json(res, 400, { error: "Enter a cluster name." });
        if (clusterNameExists.get(userId, name, clusterId)) return json(res, 409, { error: "A cluster with that name already exists." });
        renameCluster.run(name, clusterId, userId);
        return json(res, 200, { ok: true, cluster: { id: clusterId, name, status: current.status, accountCount: current.accountCount } });
      } catch (error) { return json(res, 400, { error: error.message }); }
    }
    if (req.method === "DELETE") {
      db.exec("BEGIN IMMEDIATE");
      try {
        recordRevocation.run(clusterId, userId, current.sourceName || "", new Date().toISOString());
        clusterShares.deleteByCluster(clusterId, userId);
        deleteCluster.run(clusterId, userId);
        db.exec("COMMIT");
      } catch (error) { db.exec("ROLLBACK"); return json(res, 500, { error: error.message }); }
      return json(res, 200, { ok: true, deleted: true });
    }
  }
  if (pathname === "/api/dashboard" && req.method === "GET") return json(res, 200, dashboardData(userId));
  if (pathname === "/api/accounts/totp" && req.method === "GET") {
    const nowMs = Date.now();
    const codes = {};
    for (const row of getAccessibleApprovedClusters(userId)) {
      let payload;
      try { payload = JSON.parse(row.payload || "{}"); } catch { continue; }
      for (const acc of payload.accounts || []) {
        if (!acc || typeof acc.totpSecret !== "string" || !acc.totpSecret.trim()) continue;
        const emailKey = String(acc.email || "").trim().toLowerCase();
        if (!emailKey) continue;
        const totp = generateTotp(acc.totpSecret, nowMs);
        if (!totp) continue;
        codes[`${row.id}::${emailKey}`] = {
          clusterId: row.id,
          email: acc.email,
          ...totp,
        };
      }
    }
    return json(res, 200, { serverTime: nowMs, period: 30, codes });
  }
  if (pathname === "/api/accounts/password" && req.method === "POST") {
    if (!sameOrigin(req)) return json(res, 403, { error: "Request origin was rejected." });
    try {
      const body = await readBody(req, 16_384);
      const clusterId = String(body?.clusterId || "").trim();
      const emailKey = String(body?.email || "").trim().toLowerCase();
      if (!clusterId || !emailKey) return json(res, 400, { error: "clusterId and email are required." });
      const row = getAccessibleApprovedClusters(userId).find((item) => item.id === clusterId);
      if (!row) return json(res, 404, { error: "Cluster not found." });
      const payload = JSON.parse(row.payload || "{}");
      const acc = (payload.accounts || []).find(
        (item) => String(item?.email || "").trim().toLowerCase() === emailKey,
      );
      if (!acc || typeof acc.password !== "string" || !acc.password) {
        return json(res, 404, { error: "No password synced for this account." });
      }
      return json(res, 200, { clusterId, email: acc.email, password: acc.password });
    } catch (error) {
      return json(res, 400, { error: error.message });
    }
  }
  if (pathname.startsWith("/api/cluster/") && req.method === "GET") {
    const name = decodeURIComponent(pathname.slice("/api/cluster/".length));
    const row = getAccessibleApprovedClusters(userId).find((item) => item.name === name);
    return row ? json(res, 200, { name: row.name, id: row.id, shared: row.shared, sharedBy: row.sharedBy, receivedAt: row.receivedAt, lastSeenAt: row.lastSeenAt, payload: sanitizePayloadForClient(JSON.parse(row.payload || "{}")) }) : json(res, 404, { error: "Cluster not found." });
  }
  const file = pathname === "/" ? "index.html"
    : pathname === "/login" ? "login.html"
    : (pathname === "/caculate" || pathname === "/calculate") ? "caculate.html"
    : pathname.slice(1);
  if (file.includes("..") || file.includes("\\")) return json(res, 400, { error: "Invalid path." });
  const filePath = path.join(PUBLIC_DIR, file);
  fs.readFile(filePath, (error, content) => {
    if (error) return json(res, 404, { error: "Not found." });
    const type = file.endsWith(".css") ? "text/css; charset=utf-8" : file.endsWith(".js") ? "text/javascript; charset=utf-8" : file.endsWith(".svg") ? "image/svg+xml" : "text/html; charset=utf-8";
    res.writeHead(200, { ...securityHeaders(), "Content-Type": type, "Cache-Control": "no-store" }); res.end(content);
  });
});
server.listen(PORT, "0.0.0.0", () => console.log(`reward-dashboard-back listening on :${PORT}`));
for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => { db.close(); server.close(() => process.exit(0)); });
