'use strict';

const crypto = require('node:crypto');

const QUEUE_TTL_MS = 2 * 60 * 1000;
const RUNNING_ACK_TIMEOUT_MS = 90 * 1000;

function parseJsonSafe(raw, fallback) {
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

module.exports = function createClusterCommandsStore(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS cluster_commands (
    id TEXT PRIMARY KEY,
    cluster_id TEXT NOT NULL,
    owner_user_id TEXT NOT NULL,
    requested_by_user_id TEXT NOT NULL,
    action TEXT NOT NULL,
    payload_json TEXT NOT NULL DEFAULT '{}',
    target_emails_json TEXT NOT NULL DEFAULT '[]',
    status TEXT NOT NULL,
    error TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    expires_at TEXT NOT NULL
  ) STRICT`);
  db.exec(`CREATE INDEX IF NOT EXISTS cluster_commands_cluster_idx
    ON cluster_commands(cluster_id, owner_user_id, status, created_at DESC)`);

  const expireQueuedStmt = db.prepare(`UPDATE cluster_commands
    SET status = 'expired', error = COALESCE(error, 'Cluster did not pick up command before timeout.'), updated_at = ?
    WHERE status = 'queued' AND expires_at <= ?`);

  const expireRunningStmt = db.prepare(`UPDATE cluster_commands
    SET status = 'expired', error = COALESCE(error, 'Cluster did not confirm command execution in time.'), updated_at = ?
    WHERE status = 'running' AND updated_at <= ?`);

  const getActiveStmt = db.prepare(`SELECT id, cluster_id AS clusterId, owner_user_id AS ownerUserId,
    requested_by_user_id AS requestedByUserId, action, payload_json AS payloadJson,
    target_emails_json AS targetEmailsJson, status, error, created_at AS createdAt,
    updated_at AS updatedAt, expires_at AS expiresAt
    FROM cluster_commands
    WHERE cluster_id = ? AND owner_user_id = ? AND status IN ('queued', 'running')
    ORDER BY created_at DESC LIMIT 1`);

  const getLatestStmt = db.prepare(`SELECT id, cluster_id AS clusterId, owner_user_id AS ownerUserId,
    requested_by_user_id AS requestedByUserId, action, payload_json AS payloadJson,
    target_emails_json AS targetEmailsJson, status, error, created_at AS createdAt,
    updated_at AS updatedAt, expires_at AS expiresAt
    FROM cluster_commands
    WHERE cluster_id = ? AND owner_user_id = ?
    ORDER BY created_at DESC LIMIT 1`);

  const getNextQueuedStmt = db.prepare(`SELECT id, cluster_id AS clusterId, owner_user_id AS ownerUserId,
    requested_by_user_id AS requestedByUserId, action, payload_json AS payloadJson,
    target_emails_json AS targetEmailsJson, status, error, created_at AS createdAt,
    updated_at AS updatedAt, expires_at AS expiresAt
    FROM cluster_commands
    WHERE cluster_id = ? AND owner_user_id = ? AND status = 'queued'
    ORDER BY created_at ASC, rowid ASC LIMIT 1`);

  const getByIdStmt = db.prepare(`SELECT id, cluster_id AS clusterId, owner_user_id AS ownerUserId,
    requested_by_user_id AS requestedByUserId, action, payload_json AS payloadJson,
    target_emails_json AS targetEmailsJson, status, error, created_at AS createdAt,
    updated_at AS updatedAt, expires_at AS expiresAt
    FROM cluster_commands
    WHERE id = ? AND cluster_id = ? AND owner_user_id = ?`);

  const insertStmt = db.prepare(`INSERT INTO cluster_commands
    (id, cluster_id, owner_user_id, requested_by_user_id, action, payload_json, target_emails_json, status, error, created_at, updated_at, expires_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, 'queued', NULL, ?, ?, ?)`);

  const markRunningStmt = db.prepare(`UPDATE cluster_commands
    SET status = 'running', updated_at = ?
    WHERE id = ? AND status = 'queued'`);

  const ackStmt = db.prepare(`UPDATE cluster_commands
    SET status = ?, error = ?, updated_at = ?
    WHERE id = ? AND cluster_id = ? AND owner_user_id = ? AND status IN ('queued', 'running')`);

  const pruneOldStmt = db.prepare(`DELETE FROM cluster_commands
    WHERE status NOT IN ('queued', 'running') AND updated_at < ?`);

  const waiters = new Map(); // "ownerUserId::clusterId" -> Set<() => void>
  const activePollers = new Map(); // "ownerUserId::clusterId" -> lastSeenMs

  function waiterKey(ownerUserId, clusterId) {
    return `${ownerUserId}::${clusterId}`;
  }

  function mapRow(row) {
    if (!row) return null;
    return {
      id: row.id,
      clusterId: row.clusterId,
      ownerUserId: row.ownerUserId,
      requestedByUserId: row.requestedByUserId,
      action: row.action,
      payload: parseJsonSafe(row.payloadJson, {}),
      targetEmails: parseJsonSafe(row.targetEmailsJson, []),
      status: row.status,
      error: row.error || null,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
      expiresAt: row.expiresAt,
    };
  }

  function expireStale(nowMs = Date.now()) {
    const nowIso = new Date(nowMs).toISOString();
    const runCutoffIso = new Date(nowMs - RUNNING_ACK_TIMEOUT_MS).toISOString();
    expireQueuedStmt.run(nowIso, nowIso);
    expireRunningStmt.run(nowIso, runCutoffIso);
  }

  function markPollerSeen(ownerUserId, clusterId, nowMs = Date.now()) {
    activePollers.set(waiterKey(ownerUserId, clusterId), nowMs);
  }

  function isPollerRecent(ownerUserId, clusterId, maxAgeMs = 120_000, nowMs = Date.now()) {
    const seen = activePollers.get(waiterKey(ownerUserId, clusterId));
    return typeof seen === 'number' && (nowMs - seen) <= maxAgeMs;
  }

  function wakePollers(ownerUserId, clusterId) {
    const key = waiterKey(ownerUserId, clusterId);
    const set = waiters.get(key);
    if (!set || !set.size) return;
    for (const fn of [...set]) {
      try { fn(); } catch {}
    }
  }

  function enqueueCommand({
    clusterId,
    ownerUserId,
    requestedByUserId,
    action = 'start',
    payload = {},
    targetEmails = [],
    ttlMs = QUEUE_TTL_MS,
  }) {
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const expiresIso = new Date(nowMs + Math.max(10_000, Number(ttlMs) || QUEUE_TTL_MS)).toISOString();
    const id = `cmd_${crypto.randomUUID().slice(0, 12)}`;

    db.exec('BEGIN IMMEDIATE');
    try {
      expireStale(nowMs);
      const existing = getActiveStmt.get(clusterId, ownerUserId);
      if (existing && !payload.workerPool) {
        db.exec('ROLLBACK');
        return {
          ok: false,
          status: 409,
          error: 'Cluster đang bận xử lý lệnh khác, vui lòng thử lại sau.',
          activeCommand: mapRow(existing),
        };
      }
      if (payload.workerPool) {
        const targets = new Set(targetEmails.map(e=>e.toLowerCase()));
        const pending = db.prepare("SELECT target_emails_json FROM cluster_commands WHERE cluster_id=? AND owner_user_id=? AND status IN ('queued','running')").all(clusterId,ownerUserId);
        if (pending.some(row=>JSON.parse(row.target_emails_json).some(e=>targets.has(e.toLowerCase())))) {
          db.exec('ROLLBACK');
          return { ok:false, status:409, error:'Account already queued.' };
        }
      }
      insertStmt.run(
        id,
        clusterId,
        ownerUserId,
        requestedByUserId,
        action,
        JSON.stringify(payload || {}),
        JSON.stringify(Array.isArray(targetEmails) ? targetEmails : []),
        nowIso,
        nowIso,
        expiresIso,
      );
      const created = mapRow(getByIdStmt.get(id, clusterId, ownerUserId));
      db.exec('COMMIT');
      wakePollers(ownerUserId, clusterId);
      return { ok: true, status: 202, command: created };
    } catch (err) {
      try { db.exec('ROLLBACK'); } catch {}
      throw err;
    }
  }

  function claimNextCommand(clusterId, ownerUserId) {
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    db.exec('BEGIN IMMEDIATE');
    try {
      expireStale(nowMs);
      const next = getNextQueuedStmt.get(clusterId, ownerUserId);
      if (!next) {
        db.exec('COMMIT');
        return null;
      }
      const res = markRunningStmt.run(nowIso, next.id);
      if (!res.changes) {
        db.exec('COMMIT');
        return null;
      }
      const claimed = mapRow(getByIdStmt.get(next.id, clusterId, ownerUserId));
      db.exec('COMMIT');
      return claimed;
    } catch (err) {
      try { db.exec('ROLLBACK'); } catch {}
      throw err;
    }
  }

  function waitForCommand(clusterId, ownerUserId, { timeoutMs = 25_000, onAbort } = {}) {
    markPollerSeen(ownerUserId, clusterId);
    const immediate = claimNextCommand(clusterId, ownerUserId);
    if (immediate) return Promise.resolve(immediate);

    return new Promise((resolve) => {
      const key = waiterKey(ownerUserId, clusterId);
      let set = waiters.get(key);
      if (!set) {
        set = new Set();
        waiters.set(key, set);
      }
      let settled = false;
      const cleanup = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        set.delete(onWake);
        if (set.size === 0) waiters.delete(key);
      };
      const onWake = () => {
        if (settled) return;
        const claimed = claimNextCommand(clusterId, ownerUserId);
        if (claimed) {
          cleanup();
          resolve(claimed);
        }
      };
      const timer = setTimeout(() => {
        cleanup();
        resolve(null);
      }, timeoutMs);
      if (timer.unref) timer.unref();
      set.add(onWake);
      if (typeof onAbort === 'function') {
        onAbort(() => {
          cleanup();
          resolve(null);
        });
      }
    });
  }

  function ackCommand({ commandId, clusterId, ownerUserId, status, error = null }) {
    if (!['succeeded', 'failed', 'busy'].includes(status)) {
      return null;
    }
    const nowIso = new Date().toISOString();
    const res = ackStmt.run(status, error ? String(error).slice(0, 500) : null, nowIso, commandId, clusterId, ownerUserId);
    if (!res.changes) return null;
    // Prune completed commands older than 24h occasionally.
    pruneOldStmt.run(new Date(Date.now() - 24 * 3600 * 1000).toISOString());
    return mapRow(getByIdStmt.get(commandId, clusterId, ownerUserId));
  }

  function getActiveCommand(clusterId, ownerUserId) {
    expireStale();
    return mapRow(getActiveStmt.get(clusterId, ownerUserId));
  }

  function getLatestCommand(clusterId, ownerUserId) {
    expireStale();
    return mapRow(getLatestStmt.get(clusterId, ownerUserId));
  }

  function summarizeForViewer(cmd, { viewerUserId, isOwner }) {
    if (!cmd) return null;
    const active = cmd.status === 'queued' || cmd.status === 'running';
    if (isOwner || cmd.requestedByUserId === viewerUserId) {
      return {
        id: cmd.id,
        status: cmd.status,
        action: cmd.action,
        targetEmails: cmd.targetEmails,
        error: cmd.error,
        createdAt: cmd.createdAt,
        updatedAt: cmd.updatedAt,
        busy: active,
      };
    }
    if (!active) return null;
    return {
      busy: true,
      status: cmd.status,
      otherUser: true,
    };
  }

  function closeAllWaiters() {
    for (const set of waiters.values()) {
      for (const fn of [...set]) {
        try { fn(); } catch {}
      }
    }
    waiters.clear();
  }

  return {
    lookup: (id, cluster, owner) => mapRow(getByIdStmt.get(id,cluster,owner)),
    enqueueCommand,
    claimNextCommand,
    waitForCommand,
    ackCommand,
    getActiveCommand,
    getLatestCommand,
    summarizeForViewer,
    markPollerSeen,
    isPollerRecent,
    expireStale,
    closeAllWaiters,
  };
};
