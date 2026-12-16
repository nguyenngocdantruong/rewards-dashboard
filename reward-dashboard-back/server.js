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
const USER = process.env.DASHBOARD_USERNAME || "admin";
const PASS = process.env.DASHBOARD_PASSWORD || crypto.randomBytes(32).toString("hex");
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
// Absorb brief external writes without stalling a full refresh interval.
db.exec("PRAGMA busy_timeout=250");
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
const clusterCommands = require("./lib/cluster-commands")(db);
const { createManaged, vaultKey } = require("./lib/managed");
const managedWatchers = new Map();
const managed = createManaged({db, key:vaultKey(DATA_DIR),notify(uid){
  for(const [stream,viewer] of managedWatchers){
    if(viewer===uid||viewer==="admin")stream.write("event: refresh\ndata: {}\n\n");
  }
}});
function maintain(method) {
  try { managed[method](); } catch (err) { console.error("Managed scheduler", err.code || err.name); }
}
setInterval(()=>maintain("tick"), 5000).unref();
setInterval(()=>maintain("prune"), 3600000).unref();
maintain("prune");
const sseClients = new Map(); // userId -> Set<res>

function addSseClient(userId, res) {
  let set = sseClients.get(userId);
  if (!set) {
    set = new Set();
    sseClients.set(userId, set);
  }
  set.add(res);
}

function removeSseClient(userId, res) {
  const set = sseClients.get(userId);
  if (!set) return;
  set.delete(res);
  if (set.size === 0) sseClients.delete(userId);
}

function broadcastToUsers(userIds, eventName, data) {
  const payload = `event: ${eventName}\ndata: ${JSON.stringify(data)}\n\n`;
  const unique = new Set(userIds.filter(Boolean));
  for (const uid of unique) {
    const set = sseClients.get(uid);
    if (!set) continue;
    for (const res of [...set]) {
      if (res.writableEnded) {
        removeSseClient(uid, res);
        continue;
      }
      if (["run-logs","account-progress"].includes(eventName) && !res.hasLogAccess()) {
        removeSseClient(uid, res);
        res.end();
        continue;
      }
      try { res.write(payload); } catch { removeSseClient(uid, res); }
    }
  }
}

function notifyClusterAudience(clusterId, ownerUserId, eventName, data) {
  const sharedIds = clusterId && ownerUserId
    ? clusterShares.listSharedTargetUserIds(clusterId, ownerUserId)
    : [];
  broadcastToUsers([ownerUserId, ...sharedIds], eventName, data);
}

const sseKeepaliveTimer = setInterval(() => {
  for (const [uid, set] of sseClients) {
    for (const res of [...set]) {
      if (res.writableEnded) {
        removeSseClient(uid, res);
        continue;
      }
      try { res.write(": ping\n\n"); } catch { removeSseClient(uid, res); }
    }
  }
}, 25_000);
if (sseKeepaliveTimer.unref) sseKeepaliveTimer.unref();

function getAccessibleApprovedClusters(userId = usersStore.ADMIN_USER_ID) {
  const counts = clusterShares.shareCountsByOwner(userId);
  const owned = getApprovedClusters.all(userId).map((row) => ({
    ...row,
    ownerUserId: userId,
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
const approvedLogSource = db.prepare("SELECT 1 FROM clusters WHERE cluster_id = ? AND owner_user_id = ? AND status = 'approved'");
function logAccess({clusterId, owner, user}) {
  if (!approvedLogSource.get(clusterId, owner)) return null;
  if (owner === user) return { runAll: true, shareAll: true };
  return clusterShares.listSharesForCluster(clusterId, owner).find(share => share.targetUserId === user);
}
function canRunPoolCommand(cmd) {
  const share = logAccess({clusterId:cmd.clusterId,owner:cmd.ownerUserId,user:cmd.requestedByUserId});
  return share && (share.runAll || cmd.targetEmails.every(email=>share.runnableEmails.includes(email.toLowerCase())));
}
// A viewer may see account state, never another user's log, job id or job totals.
function observeAccounts(s, viewer, response) {
  if (!approvedLogSource.get(s.clusterId,s.owner)) return;
  const audiences = [{targetUserId:s.owner,shareAll:true}, ...clusterShares.listSharesForCluster(s.clusterId,s.owner)];
  for (const share of audiences) {
    const user = share.targetUserId;
    if (user===s.user || (viewer && user!==viewer) || !sseClients.has(user)) continue;
    const states = {};
    for (const email of s.targets) {
      if (!share.shareAll && !share.sharedEmails.includes(email)) continue;
      const phase = s.status==="interrupted" ? "interrupted" : s.progress.phase;
      const state = s.progress.states?.[email];
      states[email] = state && state!=="running" ? state : phase==="running" && !state ? "queued" : phase;
    }
    if (!Object.keys(states).length) continue;
    const data = {clusterId:s.clusterId, states, active:s.status==="live"};
    if (response) response.write(`event: account-progress\ndata: ${JSON.stringify(data)}\n\n`);
    else broadcastToUsers([user],"account-progress",data);
  }
}
const liveLogs = require("./lib/live-logs")(broadcastToUsers, logAccess, observeAccounts);
setInterval(() => liveLogs.prune(), 15000).unref();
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
  if (ssoUser && (process.env.REQUIRE_AUTHENTIK_UID!=="1"||req.headers["x-authentik-uid"])) {
    const groups = String(req.headers["x-authentik-groups"] || "")
      .split("|")
      .map((g) => g.trim().toLowerCase())
      .filter(Boolean);
    const isSsoAdmin = groups.includes("authentik admins");
    const user = usersStore.findOrProvisionSsoUser({ username: ssoUser, isAdmin: isSsoAdmin,subject:req.headers["x-authentik-uid"] });
    if (user) {
      return { token: "sso", userId: user.id, username: user.username, role: user.role, expiresAt: Date.now() + 86400_000, sso: true };
    }
    return null;
  }
  return null;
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
    const rawPayload = sanitizePayloadForClient(JSON.parse(row.payload || "{}"));
    const clusterOwnerId = row.shared ? row.ownerUserId : ownerUserId;
    const isOwner = !row.shared;
    const runnableSet = new Set(Array.isArray(row.runnableEmails) ? row.runnableEmails : []);
    const accountsWithPerms = Array.isArray(rawPayload.accounts)
      ? rawPayload.accounts.map((acc) => {
          const emailKey = String(acc?.email || "").trim().toLowerCase();
          const runnableTarget = Boolean(acc?.configured && Number.isInteger(acc?.index));
          const canRun = runnableTarget && (isOwner || Boolean(row.runAll) || runnableSet.has(emailKey));
          return { ...acc, canRun };
        })
      : [];
    const payload = { ...rawPayload, accounts: accountsWithPerms };
    const lastSeenAt = row.lastSeenAt || row.receivedAt;
    const age = now - Date.parse(lastSeenAt || "");
    const online = Number.isFinite(age) && age < CLUSTER_OFFLINE_MS;
    const remoteControl = Boolean(
      payload?.capabilities?.remoteControl ||
      clusterCommands.isPollerRecent(clusterOwnerId, row.id),
    );
    const botRunning = Boolean(payload?.status?.botRunning);
    const activeCmd = clusterCommands.getActiveCommand(row.id, clusterOwnerId);
    const latestCmd = activeCmd || clusterCommands.getLatestCommand(row.id, clusterOwnerId);
    const remoteBusy = !payload.capabilities?.workerPool && (botRunning || Boolean(activeCmd));
    const commandStatus = clusterCommands.summarizeForViewer(latestCmd, {
      viewerUserId: ownerUserId,
      isOwner,
    });
    const canRunAll = isOwner || Boolean(row.shareAll && row.runAll);
    const canRunAny = accountsWithPerms.some((acc) => acc.canRun);
    return {
      ...row,
      payload,
      online,
      remoteControl,
      botRunning,
      remoteBusy,
      canRunAll,
      canRunAny,
      commandStatus,
      lastSeenAt,
      lastSeenMinutes: Number.isFinite(age) ? Math.max(0, Math.floor(age / 60_000)) : null,
    };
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

const server = http.createServer((req, res) => {
  handleRequest(req, res).catch((error) => {
    if (res.headersSent) return res.destroy();
    if (error.code === "ERR_SQLITE_ERROR" && error.errcode === 5) {
      return json(res, 503, { error: "Dữ liệu đang bận. Vui lòng thử lại." });
    }
    console.error("Central request failed", error.code || error.name);
    return json(res, 500, { error: "Không thể xử lý yêu cầu." });
  });
});
async function handleRequest(req, res) {
  const url = new URL(req.url, "http://localhost");
  const { pathname } = url;
  if (pathname === "/api/health" && req.method === "GET") return json(res, 200, { ok: true });
  if (pathname === "/api/ping" && req.method === "POST") {
    const apiUser = resolveApiUser(req);
    if (!apiUser) return json(res, 401, { error: "Invalid API token." });
    try {
      const body = await readBody(req, 4096);
      const result = receiveClusterHeartbeat(apiUser.id, body, new Date().toISOString());
      if (result.status === 200 && result.body?.clusterId) {
        if (body?.capabilities?.remoteControl) {
          clusterCommands.markPollerSeen(apiUser.id, result.body.clusterId);
        }
        notifyClusterAudience(result.body.clusterId, apiUser.id, "update", {
          reason: "ping",
          clusterId: result.body.clusterId,
        });
      }
      return json(res, result.status, result.body);
    } catch (error) { return json(res, 400, { error: error.message }); }
  }
  if (pathname === "/api/commands/poll" && req.method === "GET") {
    const apiUser = resolveApiUser(req);
    if (!apiUser) return json(res, 401, { error: "Invalid API token." });
    const clusterId = String(url.searchParams.get("clusterId") || "").trim();
    if (!clusterId || !validClusterId(clusterId)) {
      return json(res, 400, { error: "A valid clusterId is required." });
    }
    const row = getClusterById.get(clusterId, apiUser.id);
    if (!row || row.status !== "approved") {
      return json(res, 404, { error: "Approved cluster not found." });
    }
    const wasRecentPoller = clusterCommands.isPollerRecent(apiUser.id, clusterId);
    updateClusterHeartbeat.run(new Date().toISOString(), clusterId, apiUser.id);
    clusterCommands.markPollerSeen(apiUser.id, clusterId);
    if (!wasRecentPoller) {
      notifyClusterAudience(clusterId, apiUser.id, "update", {
        reason: "remote-online",
        clusterId,
      });
    }
    let abortCb = null;
    const onClose = () => { if (abortCb) abortCb(); };
    req.on("close", onClose);
    try {
      const cmd = await clusterCommands.waitForCommand(clusterId, apiUser.id, {
        timeoutMs: 25_000,
        onAbort: (fn) => { abortCb = fn; },
      });
      req.off("close", onClose);
      if (res.writableEnded || req.destroyed) return;
      if (!cmd) {
        res.writeHead(204, { ...securityHeaders(), "Cache-Control": "no-store" });
        return res.end();
      }
      const { streamLogs, workerPool, ...botPayload } = cmd.payload;
      if (workerPool && url.searchParams.get("pool") !== "1") {
        clusterCommands.ackCommand({...cmd,commandId:cmd.id,status:"failed",error:"Pool unavailable"});
        return json(res,409,{error:"Pool unavailable"});
      }
      if (workerPool && !canRunPoolCommand(cmd)) {
        clusterCommands.ackCommand({...cmd,commandId:cmd.id,status:"failed",error:"Permission revoked"});
        return json(res,403,{error:"Permission revoked"});
      }
      liveLogs.open(cmd);
      notifyClusterAudience(clusterId, apiUser.id, "update", {
        reason: "command-running",
        clusterId,
        commandId: cmd.id,
      });
      return json(res, 200, {
        command: {
          id: cmd.id,
          action: cmd.action,
          payload: botPayload,
          ...(streamLogs || workerPool ? { streamLogs, workerPool, targetEmails: cmd.targetEmails } : {}),
          createdAt: cmd.createdAt,
        },
      });
    } catch (error) {
      req.off("close", onClose);
      if (!res.writableEnded) return json(res, 500, { error: error.message });
      return;
    }
  }
  const authorizeMatch = pathname.match(/^\/api\/commands\/([^/]+)\/authorize$/);
  if (authorizeMatch && req.method === "POST") {
    const owner = resolveApiUser(req);
    if (!owner) return json(res,401,{error:"Invalid API token."});
    try {
      const {clusterId} = await readBody(req,4096);
      const cmd = clusterCommands.lookup(authorizeMatch[1],clusterId,owner.id);
      if (!cmd?.payload.workerPool || !["running","succeeded"].includes(cmd.status) ||
          liveLogs.cancelling(cmd.id) || !canRunPoolCommand(cmd)) return json(res,403,{error:"Permission revoked."});
      return json(res,200,{ok:true});
    } catch { return json(res,400,{error:"Invalid request"}); }
  }
  const logsMatch = pathname.match(/^\/api\/commands\/([^/]+)\/logs$/);
  if (logsMatch && req.method === "POST") {
    const apiUser = resolveApiUser(req);
    if (!apiUser) return json(res, 401, { error: "Invalid API token." });
    try {
      const body = await readBody(req, 320 * 1024);
      if (!Array.isArray(body?.rows)) return json(res, 400, { error: "Invalid log batch." });
      if (!liveLogs.has(logsMatch[1]) && typeof body.clusterId === "string") {
        const cmd = clusterCommands.lookup(logsMatch[1],body.clusterId,apiUser.id);
        if (cmd?.payload.workerPool && ["running","succeeded"].includes(cmd.status)) liveLogs.open(cmd);
      }
      if (!liveLogs.append(logsMatch[1], apiUser.id, body)) return json(res, 404, { error: "Stream not found." });
      return json(res, 200, { ok: true, cancel:liveLogs.cancelling(logsMatch[1]) });
    } catch (error) { return json(res, 400, { error: error.message }); }
  }
  const cmdAckMatch = pathname.match(/^\/api\/commands\/([^/]+)\/ack$/);
  if (cmdAckMatch && req.method === "POST") {
    const apiUser = resolveApiUser(req);
    if (!apiUser) return json(res, 401, { error: "Invalid API token." });
    let commandId;
    try { commandId = decodeURIComponent(cmdAckMatch[1]); }
    catch { return json(res, 400, { error: "Invalid command ID." }); }
    try {
      const body = await readBody(req, 8192);
      const clusterId = String(body?.clusterId || "").trim();
      const status = String(body?.status || "").trim();
      if (!clusterId || !["succeeded", "failed", "busy"].includes(status)) {
        return json(res, 400, { error: "clusterId and valid status (succeeded|failed|busy) are required." });
      }
      const updated = clusterCommands.ackCommand({
        commandId,
        clusterId,
        ownerUserId: apiUser.id,
        status,
        error: body?.error || null,
      });
      if (!updated) return json(res, 404, { error: "Active command not found." });
      if (updated.status !== "succeeded") liveLogs.interrupt(updated.id);
      notifyClusterAudience(clusterId, apiUser.id, "update", {
        workerPool:!!updated.payload.workerPool,
        reason: "command-ack",
        clusterId,
        commandId: updated.id,
        status: updated.status,
        ...(updated.payload.workerPool ? {} : {requestedByUserId:updated.requestedByUserId}),
      });
      return json(res, 200, { ok: true, status: updated.status });
    } catch (error) { return json(res, 400, { error: error.message }); }
  }
  if (pathname === "/api/login") return json(res,403,{error:"Đăng nhập qua Authentik."});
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
      ...(fresh.id==="admin"?{ingestToken:fresh.ingestToken}:{}),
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
      if (result.status === 200 && result.body?.clusterId) {
        if (body?.capabilities?.remoteControl) {
          clusterCommands.markPollerSeen(apiUser.id, result.body.clusterId);
        }
        notifyClusterAudience(result.body.clusterId, apiUser.id, "update", {
          reason: "ingest",
          clusterId: result.body.clusterId,
        });
      } else if (result.status === 202) {
        broadcastToUsers([apiUser.id], "update", { reason: "pending-cluster" });
      }
      return json(res, result.status, result.body);
    } catch (error) { return json(res, 400, { error: error.message }); }
  }
  if (pathname === "/api/agent" && req.method === "POST") {
    try {
      const body=await readBody(req,256*1024);
      return json(res,200,managed.agent(req.headers.authorization?.match(/^Bearer ([a-f0-9]{64})$/)?.[1],body));
    } catch(e){return json(res,e.statusCode||400,{error:"Invalid worker request"});}
  }
  const currentSession = webSession(req);
  if (!currentSession) return json(res,401,{error:"Cần đăng nhập qua Authentik."});
  const userId = currentSession.userId;
  const isAdmin = userId === usersStore.ADMIN_USER_ID;
  if(pathname==="/api/managed/events" && req.method==="GET"){
    res.writeHead(200,{...securityHeaders(),"Content-Type":"text/event-stream","Cache-Control":"no-store","X-Accel-Buffering":"no"});
    managedWatchers.set(res,userId);
    res.write(": ready\n\n");
    const timer=setInterval(()=>res.write(": alive\n\n"),15000);
    req.on("close",()=>{managedWatchers.delete(res);clearInterval(timer);});
    return;
  }
  if (pathname === "/api/managed") {
    try {
      if(req.method==="GET")return json(res,200,managed.state(userId,url.searchParams.get("run")));
      if(req.method!=="POST"||!sameOrigin(req)||!req.headers["content-type"]?.startsWith("application/json"))
        return json(res,403,{error:"Invalid origin or request"});
      const body=await readBody(req,65536);
      if(webSession(req)?.userId!==userId)return json(res,403,{error:"Access revoked"});
      const result=await managed.action(userId,body,req.headers["x-authentik-username"]);
      return json(res,200,result||{ok:true});
    } catch(e){return json(res,e.statusCode||400,{error:e.statusCode?e.message:"Không xử lý được yêu cầu. Kiểm tra dữ liệu và thử lại."});}
  }
  if (pathname==="/runs"||pathname==="/managed.html"||(!isAdmin&&["/","/index.html","/login"].includes(pathname))) {
    res.writeHead(200,{...securityHeaders(),"Content-Type":"text/html; charset=utf-8","Cache-Control":"no-store",
      "Content-Security-Policy":"default-src 'self'; frame-ancestors 'none'; object-src 'none'; base-uri 'none'"});
    return res.end(fs.readFileSync(path.join(PUBLIC_DIR,"managed.html")));
  }
  if (!isAdmin&&!["/managed.js","/managed-tables.js","/managed.css","/icons.js","/favicon.svg"].includes(pathname))
    return json(res,403,{error:"Admin access required."});
  if(pathname==="/login"){res.writeHead(302,{Location:"/"});return res.end();}
  if(pathname.startsWith("/api/users")&&req.method!=="GET"||pathname==="/api/account/password")
    return json(res,403,{error:"Quản lý người dùng qua Authentik và trang điều phối."});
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
  const userPlanner = rewardPlanner.forUser(userId);
  const cancelMatch = pathname.match(/^\/api\/commands\/([^/]+)\/cancel$/);
  if (cancelMatch && req.method === "POST") {
    if (!sameOrigin(req)) return json(res,403,{error:"Invalid origin"});
    if (!liveLogs.cancel(cancelMatch[1],userId)) return json(res,404,{error:"Active job not found"});
    return json(res,202,{ok:true});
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
    broadcastToUsers([userId, targetUserId], "update", { reason: "share-updated", clusterId });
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
        runAll: Boolean(body.runAll),
        runnableEmails: Array.isArray(body.runnableEmails) ? body.runnableEmails : [],
      });
      broadcastToUsers([userId, targetUserId], "update", { reason: "share-updated", clusterId });
      return json(res, 200, { ok: true, shares });
    } catch (error) { return json(res, 400, { error: error.message }); }
  }
  const clusterCmdMatch = pathname.match(/^\/api\/clusters\/([^/]+)\/commands$/);
  if (clusterCmdMatch && req.method === "POST") {
    if (!sameOrigin(req)) return json(res, 403, { error: "Request origin was rejected." });
    let clusterId;
    try { clusterId = decodeURIComponent(clusterCmdMatch[1]); }
    catch { return json(res, 400, { error: "Invalid cluster ID." }); }
    const accessible = getAccessibleApprovedClusters(userId).find((item) => item.id === clusterId);
    if (!accessible) return json(res, 404, { error: "Cluster not found." });
    const clusterOwnerId = accessible.shared ? accessible.ownerUserId : userId;
    const fullRow = getClusterById.get(clusterId, clusterOwnerId);
    if (!fullRow || fullRow.status !== "approved") {
      return json(res, 404, { error: "Cluster not found." });
    }
    let fullPayload = {};
    try { fullPayload = JSON.parse(fullRow.payload || "{}"); } catch {}
    const lastSeenAt = fullRow.lastSeenAt || fullRow.receivedAt;
    const age = Date.now() - Date.parse(lastSeenAt || "");
    const online = Number.isFinite(age) && age < CLUSTER_OFFLINE_MS;
    const remoteControl = Boolean(
      fullPayload?.capabilities?.remoteControl ||
      clusterCommands.isPollerRecent(clusterOwnerId, clusterId),
    );
    if (!remoteControl) {
      return json(res, 409, { error: "Cluster này đang chạy phiên bản cũ, chưa hỗ trợ chạy từ xa." });
    }
    if (!online) {
      return json(res, 409, { error: "Cluster đang offline, không thể gửi lệnh chạy." });
    }
    const workerPool = fullPayload?.capabilities?.workerPool === true;
    if (!workerPool && fullPayload?.status?.botRunning) {
      return json(res, 409, { error: "Cluster đang chạy tác vụ khác, vui lòng thử lại sau." });
    }
    try {
      const body = await readBody(req, 32 * 1024);
      const mode = String(body?.mode || "single").trim();
      const allFullAccounts = Array.isArray(fullPayload.accounts) ? fullPayload.accounts : [];
      const configuredAccounts = allFullAccounts.filter(
        (acc) => acc && acc.configured && Number.isInteger(acc.index) && typeof acc.email === "string",
      );
      if (!configuredAccounts.length) {
        return json(res, 409, { error: "Cluster chưa có tài khoản nào được cấu hình để chạy." });
      }
      const byEmail = new Map(
        configuredAccounts.map((acc) => [acc.email.trim().toLowerCase(), acc]),
      );
      const isOwner = !accessible.shared;
      const sharedViewEmails = new Set(
        accessible.shareAll
          ? configuredAccounts.map((acc) => acc.email.trim().toLowerCase())
          : (accessible.sharedEmails || []),
      );
      const runnableSet = new Set(Array.isArray(accessible.runnableEmails) ? accessible.runnableEmails : []);

      let startBody = {};
      let targetEmails = [];

      if (mode === "all") {
        if (!isOwner && !(accessible.shareAll && accessible.runAll)) {
          return json(res, 403, { error: "Bạn không có quyền chạy toàn bộ cluster này." });
        }
        startBody = {};
        targetEmails = configuredAccounts.map((acc) => acc.email);
      } else if (mode === "single" || mode === "selected") {
        const rawEmails = Array.isArray(body?.emails)
          ? body.emails
          : (typeof body?.email === "string" ? [body.email] : []);
        const requested = [...new Set(
          rawEmails.map((e) => String(e || "").trim().toLowerCase()).filter(Boolean),
        )];
        if (!requested.length) {
          return json(res, 400, { error: "Cần chọn ít nhất 1 tài khoản để chạy." });
        }
        const matched = [];
        for (const emailKey of requested) {
          const acc = byEmail.get(emailKey);
          if (!acc) {
            return json(res, 404, { error: "Không tìm thấy tài khoản phù hợp trên cluster." });
          }
          if (!isOwner) {
            const allowedView = accessible.shareAll || sharedViewEmails.has(emailKey);
            const allowedRun = Boolean(accessible.runAll) || runnableSet.has(emailKey);
            if (!allowedView || !allowedRun) {
              return json(res, 403, { error: "Bạn không có quyền chạy kiếm điểm cho tài khoản này." });
            }
          }
          matched.push(acc);
        }
        targetEmails = matched.map((acc) => acc.email);
        if (matched.length === 1) {
          startBody = { accountIndex: matched[0].index };
        } else {
          const selectedIdx = new Set(matched.map((acc) => acc.index));
          const excludedAccountIndexes = configuredAccounts
            .filter((acc) => !selectedIdx.has(acc.index))
            .map((acc) => acc.index);
          startBody = excludedAccountIndexes.length ? { excludedAccountIndexes } : {};
        }
      } else {
        return json(res, 400, { error: "Chế độ chạy không hợp lệ (single|selected|all)." });
      }

      if (workerPool) {
        if (liveLogs.busy(clusterId,clusterOwnerId,targetEmails)) return json(res,409,{error:"Account queued or running."});
        startBody = {workerPool:true};
      }
      if (body.streamLogs === true) {
        if (!fullPayload.capabilities?.liveLogs) return json(res, 409, { error: "Cluster does not support live logs." });
        startBody.streamLogs = true;
      }
      const enqueued = clusterCommands.enqueueCommand({
        clusterId,
        ownerUserId: clusterOwnerId,
        requestedByUserId: userId,
        action: "start",
        payload: startBody,
        targetEmails,
      });
      if (!enqueued.ok) {
        return json(res, enqueued.status || 409, { error: enqueued.error });
      }
      notifyClusterAudience(clusterId, clusterOwnerId, "update", {
        reason: "command-queued",
        clusterId,
        commandId: enqueued.command.id,
      });
      return json(res, 202, {
        ok: true,
        command: clusterCommands.summarizeForViewer(enqueued.command, {
          viewerUserId: userId,
          isOwner,
        }),
      });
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
  if (pathname === "/api/events" && req.method === "GET") {
    res.writeHead(200, {
      ...securityHeaders(),
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    });
    res.write(`event: ready\ndata: ${JSON.stringify({ ok: true, ts: Date.now() })}\n\n`);
    res.hasLogAccess = () => currentSession.expiresAt > Date.now() &&
      (currentSession.sso || sessions.has(currentSession.token));
    addSseClient(userId, res);
    liveLogs.replay(userId, res);
    req.on("close", () => removeSseClient(userId, res));
    return;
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
}
server.listen(PORT, "0.0.0.0", () => console.log(`reward-dashboard-back listening on :${server.address().port}`));
for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => {
  clusterCommands.closeAllWaiters();
  for (const set of sseClients.values()) {
    for (const res of set) { try { res.end(); } catch {} }
  }
  sseClients.clear();
  for(const stream of managedWatchers.keys())stream.end();
  db.close();
  server.close(() => process.exit(0));
});
