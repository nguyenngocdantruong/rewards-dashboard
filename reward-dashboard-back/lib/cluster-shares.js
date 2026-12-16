'use strict';
const crypto = require('node:crypto');

function normalizeEmails(list) {
  if (!Array.isArray(list)) return [];
  const seen = new Set();
  const out = [];
  for (const raw of list) {
    if (typeof raw !== 'string') continue;
    const clean = raw.trim().toLowerCase();
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
  }
  return out;
}

function filterPayloadForShare(payloadObj, shareAll, sharedEmails) {
  const src = payloadObj && typeof payloadObj === 'object' ? payloadObj : {};
  if (shareAll) return src;
  const allowed = new Set(normalizeEmails(sharedEmails));
  const accounts = (Array.isArray(src.accounts) ? src.accounts : []).filter(acc =>
    typeof acc?.email === 'string' && allowed.has(acc.email.trim().toLowerCase())
  );
  const activityDays = {};
  if (src.activityDays && typeof src.activityDays === 'object') {
    for (const [email, days] of Object.entries(src.activityDays)) {
      if (allowed.has(String(email || '').trim().toLowerCase())) {
        activityDays[email] = days;
      }
    }
  }
  return { ...src, accounts, activityDays, ...(src.capabilities?.workerPool ? {runs:[],activity:[]} : {}) };
}

module.exports = function createClusterSharesStore(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS cluster_shares (
    id TEXT PRIMARY KEY,
    cluster_id TEXT NOT NULL,
    owner_user_id TEXT NOT NULL,
    target_user_id TEXT NOT NULL,
    share_all INTEGER NOT NULL DEFAULT 0,
    shared_emails_json TEXT NOT NULL DEFAULT '[]',
    run_all INTEGER NOT NULL DEFAULT 0,
    runnable_emails_json TEXT NOT NULL DEFAULT '[]',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    UNIQUE(cluster_id, target_user_id)
  ) STRICT`);
  const shareCols = new Set(db.prepare('PRAGMA table_info(cluster_shares)').all().map(c => c.name));
  if (!shareCols.has('run_all')) {
    db.exec('ALTER TABLE cluster_shares ADD COLUMN run_all INTEGER NOT NULL DEFAULT 0');
  }
  if (!shareCols.has('runnable_emails_json')) {
    db.exec("ALTER TABLE cluster_shares ADD COLUMN runnable_emails_json TEXT NOT NULL DEFAULT '[]'");
  }
  db.exec(`CREATE INDEX IF NOT EXISTS cluster_shares_target_idx ON cluster_shares(target_user_id, cluster_id);
    CREATE INDEX IF NOT EXISTS cluster_shares_owner_idx ON cluster_shares(owner_user_id, cluster_id);`);

  const listByClusterStmt = db.prepare(`SELECT s.id, s.cluster_id AS clusterId, s.owner_user_id AS ownerUserId,
    s.target_user_id AS targetUserId, u.username AS targetUsername,
    s.share_all AS shareAll, s.shared_emails_json AS sharedEmailsJson,
    s.run_all AS runAll, s.runnable_emails_json AS runnableEmailsJson,
    s.created_at AS createdAt, s.updated_at AS updatedAt
    FROM cluster_shares s
    JOIN users u ON u.id = s.target_user_id
    WHERE s.cluster_id = ? AND s.owner_user_id = ?
    ORDER BY u.username COLLATE NOCASE`);

  const listSharedClustersForUserStmt = db.prepare(`SELECT c.name, c.cluster_id AS id, c.owner_user_id AS ownerUserId,
    u.username AS sharedBy, c.legacy_identity AS legacyIdentity,
    c.received_at AS receivedAt, c.last_seen_at AS lastSeenAt,
    c.account_count AS accountCount, c.payload,
    s.share_all AS shareAll, s.shared_emails_json AS sharedEmailsJson,
    s.run_all AS runAll, s.runnable_emails_json AS runnableEmailsJson
    FROM cluster_shares s
    JOIN clusters c ON c.cluster_id = s.cluster_id AND c.owner_user_id = s.owner_user_id
    JOIN users u ON u.id = s.owner_user_id
    WHERE s.target_user_id = ? AND c.status = 'approved'
    ORDER BY c.name COLLATE NOCASE`);

  const listTargetUsersByClusterStmt = db.prepare(`SELECT target_user_id AS targetUserId
    FROM cluster_shares WHERE cluster_id = ? AND owner_user_id = ?`);

  const countByOwnerStmt = db.prepare(`SELECT cluster_id AS clusterId, COUNT(*) AS cnt
    FROM cluster_shares WHERE owner_user_id = ? GROUP BY cluster_id`);

  const upsertStmt = db.prepare(`INSERT INTO cluster_shares
    (id, cluster_id, owner_user_id, target_user_id, share_all, shared_emails_json, run_all, runnable_emails_json, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(cluster_id, target_user_id) DO UPDATE SET
      share_all = excluded.share_all,
      shared_emails_json = excluded.shared_emails_json,
      run_all = excluded.run_all,
      runnable_emails_json = excluded.runnable_emails_json,
      updated_at = excluded.updated_at`);

  const deleteOneStmt = db.prepare('DELETE FROM cluster_shares WHERE cluster_id = ? AND owner_user_id = ? AND target_user_id = ?');
  const deleteByClusterStmt = db.prepare('DELETE FROM cluster_shares WHERE cluster_id = ? AND owner_user_id = ?');
  const deleteByUserStmt = db.prepare('DELETE FROM cluster_shares WHERE owner_user_id = ? OR target_user_id = ?');

  function mapShareRow(row) {
    let emails = [];
    let runnableEmails = [];
    try { emails = normalizeEmails(JSON.parse(row.sharedEmailsJson || '[]')); } catch {}
    try { runnableEmails = normalizeEmails(JSON.parse(row.runnableEmailsJson || '[]')); } catch {}
    const shareAll = Boolean(row.shareAll);
    const runAll = shareAll ? Boolean(row.runAll) : false;
    const sharedSet = new Set(emails);
    const cleanRunnable = runAll
      ? []
      : (shareAll ? runnableEmails : runnableEmails.filter(e => sharedSet.has(e)));
    return {
      id: row.id,
      clusterId: row.clusterId,
      ownerUserId: row.ownerUserId,
      targetUserId: row.targetUserId,
      targetUsername: row.targetUsername,
      shareAll,
      sharedEmails: emails,
      runAll,
      runnableEmails: cleanRunnable,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    };
  }

  function listSharesForCluster(clusterId, ownerUserId) {
    return listByClusterStmt.all(clusterId, ownerUserId).map(mapShareRow);
  }

  function listSharedTargetUserIds(clusterId, ownerUserId) {
    return listTargetUsersByClusterStmt.all(clusterId, ownerUserId).map(r => r.targetUserId);
  }

  function shareCountsByOwner(ownerUserId) {
    return new Map(countByOwnerStmt.all(ownerUserId).map(r => [r.clusterId, r.cnt]));
  }

  function upsertShare({
    clusterId,
    ownerUserId,
    targetUserId,
    shareAll = false,
    sharedEmails = [],
    runAll = false,
    runnableEmails = [],
  }) {
    if (!targetUserId || targetUserId === ownerUserId) {
      throw Error('Không thể chia sẻ cluster cho chính mình.');
    }
    const cleanAll = Boolean(shareAll);
    const emails = cleanAll ? [] : normalizeEmails(sharedEmails);
    if (!cleanAll && emails.length === 0) {
      throw Error('Chọn ít nhất 1 tài khoản để chia sẻ hoặc bật "Chia sẻ tất cả".');
    }
    const cleanRunAll = cleanAll ? Boolean(runAll) : false;
    const sharedSet = new Set(emails);
    const cleanRunnable = cleanRunAll
      ? []
      : (cleanAll
        ? normalizeEmails(runnableEmails)
        : normalizeEmails(runnableEmails).filter(e => sharedSet.has(e)));
    const nowIso = new Date().toISOString();
    const id = `shr_${crypto.randomUUID().slice(0, 12)}`;
    upsertStmt.run(
      id,
      clusterId,
      ownerUserId,
      targetUserId,
      cleanAll ? 1 : 0,
      JSON.stringify(emails),
      cleanRunAll ? 1 : 0,
      JSON.stringify(cleanRunnable),
      nowIso,
      nowIso,
    );
    return listSharesForCluster(clusterId, ownerUserId);
  }

  function revokeShare(clusterId, ownerUserId, targetUserId) {
    deleteOneStmt.run(clusterId, ownerUserId, targetUserId);
    return listSharesForCluster(clusterId, ownerUserId);
  }

  function getSharedApprovedClustersForUser(targetUserId) {
    return listSharedClustersForUserStmt.all(targetUserId).map(row => {
      let parsed = {};
      try { parsed = JSON.parse(row.payload || '{}'); } catch {}
      let emails = [];
      let runnableEmails = [];
      try { emails = normalizeEmails(JSON.parse(row.sharedEmailsJson || '[]')); } catch {}
      try { runnableEmails = normalizeEmails(JSON.parse(row.runnableEmailsJson || '[]')); } catch {}
      const shareAll = Boolean(row.shareAll);
      const runAll = shareAll ? Boolean(row.runAll) : false;
      const sharedSet = new Set(emails);
      const cleanRunnable = runAll
        ? []
        : (shareAll ? runnableEmails : runnableEmails.filter(e => sharedSet.has(e)));
      const filtered = filterPayloadForShare(parsed, shareAll, emails);
      return {
        name: row.name,
        id: row.id,
        ownerUserId: row.ownerUserId,
        legacyIdentity: row.legacyIdentity,
        receivedAt: row.receivedAt,
        lastSeenAt: row.lastSeenAt,
        accountCount: Array.isArray(filtered.accounts) ? filtered.accounts.length : 0,
        payload: JSON.stringify(filtered),
        shared: true,
        sharedBy: row.sharedBy,
        shareAll,
        sharedEmails: emails,
        runAll,
        runnableEmails: cleanRunnable,
      };
    });
  }

  function deleteByCluster(clusterId, ownerUserId) {
    deleteByClusterStmt.run(clusterId, ownerUserId);
  }

  function deleteByUser(userId) {
    deleteByUserStmt.run(userId, userId);
  }

  return {
    filterPayloadForShare,
    listSharesForCluster,
    listSharedTargetUserIds,
    shareCountsByOwner,
    upsertShare,
    revokeShare,
    getSharedApprovedClustersForUser,
    deleteByCluster,
    deleteByUser,
  };
};
