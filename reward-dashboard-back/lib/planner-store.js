'use strict';
const crypto = require('node:crypto');
const fs = require('node:fs');
const {Worker} = require('node:worker_threads');
const path = require('node:path');
const planner = require('./planner');
const shopping = require('./shopping');

const DAY_MS = 86400000;
const DEFAULT_GROUP_ID = 'default';
const DEFAULT_OWNER_ID = 'admin';
const DEFAULT_REWARD_VALUES = Object.freeze({
  basicRewardValueVnd: 50000,
  premiumRewardValueVnd: 100000,
});
const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
const VALID_CATEGORIES = new Set(['food', 'household', 'tech', 'personal', 'fashion', 'other']);

function detectImageExt(buf) {
  if (buf.length < 12) return null;
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return 'png';
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'jpg';
  if (buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WEBP') return 'webp';
  if (buf.subarray(0, 4).toString('ascii') === 'GIF8') return 'gif';
  return null;
}

function validateRewardValues(input = {}) {
  const basicRewardValueVnd = input.basicRewardValueVnd ?? DEFAULT_REWARD_VALUES.basicRewardValueVnd;
  const premiumRewardValueVnd = input.premiumRewardValueVnd ?? DEFAULT_REWARD_VALUES.premiumRewardValueVnd;
  for (const [k, v] of [['basicRewardValueVnd', basicRewardValueVnd], ['premiumRewardValueVnd', premiumRewardValueVnd]]) {
    if (!Number.isSafeInteger(v) || v < 0 || v > 1e9) {
      throw Error(`${k}: nhập số nguyên từ 0 đến 1.000.000.000 VNĐ.`);
    }
  }
  return {basicRewardValueVnd, premiumRewardValueVnd};
}

module.exports = function createPlannerStore(db, getClusters, options = {}) {
  const uploadsDir = options.uploadsDir || null;
  if (uploadsDir) fs.mkdirSync(uploadsDir, {recursive: true});

  // Legacy table kept for migration compatibility
  db.exec(`CREATE TABLE IF NOT EXISTS reward_plan_settings (
    id INTEGER PRIMARY KEY CHECK(id=1), version INTEGER NOT NULL, json TEXT NOT NULL
  ) STRICT`);
  db.exec(`CREATE TABLE IF NOT EXISTS reward_plan_groups (
    id TEXT PRIMARY KEY,
    owner_user_id TEXT NOT NULL DEFAULT 'admin',
    name TEXT NOT NULL,
    image_file TEXT,
    version INTEGER NOT NULL DEFAULT 0,
    json TEXT NOT NULL,
    sort_order INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  ) STRICT`);
  const grpCols = new Set(db.prepare('PRAGMA table_info(reward_plan_groups)').all().map(c => c.name));
  if (!grpCols.has('owner_user_id')) db.exec("ALTER TABLE reward_plan_groups ADD COLUMN owner_user_id TEXT NOT NULL DEFAULT 'admin'");
  db.exec('CREATE INDEX IF NOT EXISTS reward_plan_groups_owner_idx ON reward_plan_groups(owner_user_id, sort_order ASC, created_at ASC)');
  db.exec(`CREATE TABLE IF NOT EXISTS wallet_last_known (
    wallet_id TEXT PRIMARY KEY,
    account_name TEXT NOT NULL,
    cluster_id TEXT NOT NULL,
    last_balance REAL NOT NULL,
    last_snapshot_at TEXT NOT NULL,
    prev_balance REAL,
    prev_snapshot_at TEXT,
    updated_at TEXT NOT NULL
  ) STRICT`);
  db.exec(`CREATE TABLE IF NOT EXISTS reward_redemptions (
    id TEXT PRIMARY KEY,
    group_id TEXT NOT NULL DEFAULT 'default',
    wallet_id TEXT NOT NULL,
    account_name TEXT NOT NULL,
    cluster_id TEXT NOT NULL,
    cluster_name TEXT NOT NULL,
    reward_id TEXT NOT NULL CHECK(reward_id IN ('basic', 'premium')),
    points_spent INTEGER NOT NULL,
    redeemed_at TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    note TEXT NOT NULL DEFAULT '',
    snapshot_balance REAL,
    snapshot_updated_at TEXT,
    status TEXT NOT NULL DEFAULT 'reconciled' CHECK(status IN ('pending_sync', 'reconciled', 'mismatch')),
    reconciled_balance REAL,
    reconciled_at TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  ) STRICT`);
  const rdmCols = new Set(db.prepare('PRAGMA table_info(reward_redemptions)').all().map(c => c.name));
  if (!rdmCols.has('group_id')) db.exec("ALTER TABLE reward_redemptions ADD COLUMN group_id TEXT NOT NULL DEFAULT 'default'");
  if (!rdmCols.has('owner_user_id')) db.exec("ALTER TABLE reward_redemptions ADD COLUMN owner_user_id TEXT NOT NULL DEFAULT 'admin'");
  db.exec('CREATE INDEX IF NOT EXISTS reward_redemptions_group_idx ON reward_redemptions(group_id, redeemed_at DESC)');
  db.exec('CREATE INDEX IF NOT EXISTS reward_redemptions_owner_idx ON reward_redemptions(owner_user_id, group_id, redeemed_at DESC)');

  db.exec(`CREATE TABLE IF NOT EXISTS wishlist_items (
    id TEXT PRIMARY KEY,
    group_id TEXT NOT NULL DEFAULT 'default',
    name TEXT NOT NULL,
    category TEXT NOT NULL DEFAULT 'other',
    price_min INTEGER NOT NULL,
    price_max INTEGER NOT NULL,
    note TEXT NOT NULL DEFAULT '',
    image_file TEXT,
    priority TEXT NOT NULL DEFAULT 'normal' CHECK(priority IN ('normal', 'high', 'urgent')),
    status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending', 'bought')),
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  ) STRICT`);
  const wlCols = new Set(db.prepare('PRAGMA table_info(wishlist_items)').all().map(c => c.name));
  if (!wlCols.has('category')) db.exec("ALTER TABLE wishlist_items ADD COLUMN category TEXT NOT NULL DEFAULT 'other'");
  if (!wlCols.has('group_id')) db.exec("ALTER TABLE wishlist_items ADD COLUMN group_id TEXT NOT NULL DEFAULT 'default'");
  if (!wlCols.has('owner_user_id')) db.exec("ALTER TABLE wishlist_items ADD COLUMN owner_user_id TEXT NOT NULL DEFAULT 'admin'");
  // Upgrade existing CHECK constraint to allow 'urgent' priority without losing data
  const wlSql = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='wishlist_items'").get()?.sql || '';
  if (wlSql && !wlSql.includes("'urgent'")) {
    db.exec('BEGIN IMMEDIATE');
    try {
      db.exec(`CREATE TABLE wishlist_items_v2 (
        id TEXT PRIMARY KEY,
        group_id TEXT NOT NULL DEFAULT 'default',
        name TEXT NOT NULL,
        category TEXT NOT NULL DEFAULT 'other',
        price_min INTEGER NOT NULL,
        price_max INTEGER NOT NULL,
        note TEXT NOT NULL DEFAULT '',
        image_file TEXT,
        priority TEXT NOT NULL DEFAULT 'normal' CHECK(priority IN ('normal', 'high', 'urgent')),
        status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending', 'bought')),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      ) STRICT`);
      db.exec(`INSERT INTO wishlist_items_v2 (id, group_id, name, category, price_min, price_max, note, image_file, priority, status, created_at, updated_at)
        SELECT id, group_id, name, category, price_min, price_max, note, image_file, priority, status, created_at, updated_at FROM wishlist_items`);
      db.exec('DROP TABLE wishlist_items');
      db.exec('ALTER TABLE wishlist_items_v2 RENAME TO wishlist_items');
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  }
  db.exec('CREATE INDEX IF NOT EXISTS wishlist_items_group_idx ON wishlist_items(group_id, status, priority, created_at DESC)');
  db.exec('CREATE INDEX IF NOT EXISTS wishlist_items_owner_idx ON wishlist_items(owner_user_id, group_id)');

  // Migrate legacy single reward_plan_settings into reward_plan_groups for default admin if empty
  const existingGroupCount = db.prepare('SELECT COUNT(*) AS cnt FROM reward_plan_groups WHERE owner_user_id = ?').get(DEFAULT_OWNER_ID).cnt;
  if (existingGroupCount === 0) {
    const legacy = db.prepare('SELECT version, json FROM reward_plan_settings WHERE id=1').get();
    const nowIso = new Date().toISOString();
    const initialJson = legacy ? legacy.json : JSON.stringify({
      config: planner.DEFAULTS,
      rewardValues: DEFAULT_REWARD_VALUES,
      selectedWalletIds: [],
    });
    const initialVersion = legacy ? legacy.version : 0;
    db.prepare(`INSERT INTO reward_plan_groups (id, owner_user_id, name, image_file, version, json, sort_order, created_at, updated_at)
      VALUES (?, ?, ?, NULL, ?, ?, 0, ?, ?)`)
      .run(DEFAULT_GROUP_ID, DEFAULT_OWNER_ID, 'Nhóm quà mặc định', initialVersion, initialJson, nowIso, nowIso);
  }

  const listGroupsStmt = db.prepare('SELECT * FROM reward_plan_groups WHERE owner_user_id = ? ORDER BY sort_order ASC, created_at ASC');
  const getGroupStmt = db.prepare('SELECT * FROM reward_plan_groups WHERE id = ? AND owner_user_id = ?');
  const insertGroupStmt = db.prepare(`INSERT INTO reward_plan_groups
    (id, owner_user_id, name, image_file, version, json, sort_order, created_at, updated_at)
    VALUES (?, ?, ?, ?, 0, ?, ?, ?, ?)`);
  const updateGroupMetaStmt = db.prepare('UPDATE reward_plan_groups SET name=?, image_file=?, updated_at=? WHERE id=? AND owner_user_id=?');
  const updateGroupJsonStmt = db.prepare('UPDATE reward_plan_groups SET version=version+1, json=?, updated_at=? WHERE id=? AND owner_user_id=? AND version=?');
  const forceUpdateGroupJsonStmt = db.prepare('UPDATE reward_plan_groups SET version=version+1, json=?, updated_at=? WHERE id=? AND owner_user_id=?');
  const deleteGroupStmt = db.prepare('DELETE FROM reward_plan_groups WHERE id = ? AND owner_user_id = ?');
  const ownsGroupImageStmt = db.prepare('SELECT 1 AS found FROM reward_plan_groups WHERE owner_user_id = ? AND image_file = ? LIMIT 1');
  const ownsWishlistImageStmt = db.prepare('SELECT 1 AS found FROM wishlist_items WHERE owner_user_id = ? AND image_file = ? LIMIT 1');

  const getWalletLastKnown = db.prepare('SELECT * FROM wallet_last_known WHERE wallet_id = ?');
  const upsertWalletLastKnown = db.prepare(`INSERT INTO wallet_last_known
    (wallet_id, account_name, cluster_id, last_balance, last_snapshot_at, prev_balance, prev_snapshot_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(wallet_id) DO UPDATE SET
      account_name=excluded.account_name,
      cluster_id=excluded.cluster_id,
      last_balance=excluded.last_balance,
      last_snapshot_at=excluded.last_snapshot_at,
      prev_balance=excluded.prev_balance,
      prev_snapshot_at=excluded.prev_snapshot_at,
      updated_at=excluded.updated_at`);

  const listRedemptionsByGroupStmt = db.prepare('SELECT * FROM reward_redemptions WHERE group_id = ? AND owner_user_id = ? ORDER BY redeemed_at DESC, created_at DESC LIMIT 200');
  const listSpendingSinceStmt = db.prepare('SELECT id, wallet_id, points_spent, redeemed_at FROM reward_redemptions WHERE owner_user_id = ? AND points_spent > 0 AND redeemed_at > ? AND redeemed_at <= ?');
  const getRedemptionStmt = db.prepare('SELECT * FROM reward_redemptions WHERE id = ? AND owner_user_id = ?');
  const insertRedemptionStmt = db.prepare(`INSERT INTO reward_redemptions
    (id, group_id, owner_user_id, wallet_id, account_name, cluster_id, cluster_name, reward_id, points_spent, redeemed_at, expires_at, note,
     snapshot_balance, snapshot_updated_at, status, reconciled_balance, reconciled_at, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  const updateRedemptionStmt = db.prepare(`UPDATE reward_redemptions SET
    wallet_id=?, account_name=?, cluster_id=?, cluster_name=?, reward_id=?, points_spent=?, redeemed_at=?, expires_at=?, note=?,
    snapshot_balance=?, snapshot_updated_at=?, status=?, reconciled_balance=?, reconciled_at=?, updated_at=?
    WHERE id=? AND owner_user_id=?`);
  const deleteRedemptionStmt = db.prepare('DELETE FROM reward_redemptions WHERE id = ? AND owner_user_id = ?');
  const deleteRedemptionsByGroupStmt = db.prepare('DELETE FROM reward_redemptions WHERE group_id = ? AND owner_user_id = ?');

  const listWishlistByGroupStmt = db.prepare("SELECT * FROM wishlist_items WHERE group_id = ? AND owner_user_id = ? ORDER BY CASE status WHEN 'pending' THEN 0 ELSE 1 END, CASE priority WHEN 'urgent' THEN 0 WHEN 'high' THEN 1 ELSE 2 END, created_at DESC");
  const getWishlistStmt = db.prepare('SELECT * FROM wishlist_items WHERE id = ? AND owner_user_id = ?');
  const insertWishlistStmt = db.prepare(`INSERT INTO wishlist_items
    (id, group_id, owner_user_id, name, category, price_min, price_max, note, image_file, priority, status, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  const updateWishlistStmt = db.prepare(`UPDATE wishlist_items SET
    name=?, category=?, price_min=?, price_max=?, note=?, image_file=?, priority=?, status=?, updated_at=? WHERE id=? AND owner_user_id=?`);
  const deleteWishlistStmt = db.prepare('DELETE FROM wishlist_items WHERE id = ? AND owner_user_id = ?');
  const deleteWishlistByGroupStmt = db.prepare('DELETE FROM wishlist_items WHERE group_id = ? AND owner_user_id = ?');

  const cachedByGroup = new Map();
  const runningByGroup = new Map();
  function invalidateCache(groupId = null) {
    if (groupId) cachedByGroup.delete(groupId);
    else cachedByGroup.clear();
  }

  function saveImageData(prefix, imageData) {
    if (!imageData) return null;
    if (typeof imageData !== 'string') throw Error('Dữ liệu ảnh không hợp lệ.');
    const match = imageData.match(/^data:image\/(png|jpeg|jpg|webp|gif);base64,([A-Za-z0-9+/=\s]+)$/i);
    if (!match) throw Error('Chỉ hỗ trợ ảnh PNG, JPG, WebP hoặc GIF.');
    const buf = Buffer.from(match[2].replace(/\s+/g, ''), 'base64');
    if (!buf.length || buf.length > MAX_IMAGE_BYTES) throw Error('Ảnh quá lớn (tối đa 5MB).');
    const ext = detectImageExt(buf);
    if (!ext) throw Error('Định dạng ảnh không hợp lệ.');
    const filename = `${prefix}_${Date.now()}.${ext}`;
    if (uploadsDir) fs.writeFileSync(path.join(uploadsDir, filename), buf);
    return filename;
  }

  function removeImageFile(filename) {
    if (!filename || !uploadsDir) return;
    if (!/^[a-zA-Z0-9_.-]+$/.test(filename) || filename.includes('..')) return;
    try { fs.unlinkSync(path.join(uploadsDir, filename)); } catch {}
  }

  function parseGroupRow(row) {
    const saved = JSON.parse(row.json || '{}');
    const selectedWalletIds = Array.isArray(saved.selectedWalletIds) ? saved.selectedWalletIds : [];
    return {
      id: row.id,
      name: row.name,
      imageUrl: row.image_file ? `/api/wishlist/images/${encodeURIComponent(row.image_file)}` : null,
      imageFile: row.image_file || null,
      version: row.version,
      config: planner.validate(saved.config),
      rewardValues: validateRewardValues(saved.rewardValues || {}),
      selectedWalletIds,
      selectedCount: selectedWalletIds.length,
      sortOrder: row.sort_order,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  function mapRedemptionRow(row) {
    return {
      id: row.id,
      groupId: row.group_id,
      walletId: row.wallet_id,
      account: row.account_name,
      clusterId: row.cluster_id,
      clusterName: row.cluster_name,
      rewardId: row.reward_id,
      pointsSpent: row.points_spent,
      redeemedAt: row.redeemed_at,
      expiresAt: row.expires_at,
      note: row.note,
      snapshotBalance: row.snapshot_balance,
      snapshotUpdatedAt: row.snapshot_updated_at,
      status: 'reconciled',
      reconciledBalance: row.reconciled_balance,
      reconciledAt: row.reconciled_at,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  function mapWishlistRow(row) {
    return {
      id: row.id,
      groupId: row.group_id,
      name: row.name,
      category: row.category || 'other',
      priceMin: row.price_min,
      priceMax: row.price_max,
      note: row.note,
      imageUrl: row.image_file ? `/api/wishlist/images/${encodeURIComponent(row.image_file)}` : null,
      imageFile: row.image_file || null,
      priority: row.priority,
      status: row.status,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  function snapshotIsNewer(currentUpdatedAt, markUpdatedAt) {
    if (!currentUpdatedAt) return false;
    if (!markUpdatedAt) return true;
    const curMs = Date.parse(currentUpdatedAt);
    const markMs = Date.parse(markUpdatedAt);
    if (Number.isFinite(curMs) && Number.isFinite(markMs)) return curMs > markMs;
    return currentUpdatedAt !== markUpdatedAt;
  }

  function validateRedemptionInput(body, snapshot) {
    const walletId = String(body.walletId || '').trim();
    const wallet = snapshot.wallets.find(w => w.id === walletId);
    if (!wallet) throw Error('Không tìm thấy tài khoản đã chọn trong danh sách cluster đã duyệt.');
    const rewardId = body.rewardId === 'premium' ? 'premium' : body.rewardId === 'basic' ? 'basic' : null;
    if (!rewardId) throw Error('Loại quà không hợp lệ.');
    const pointsSpent = Number(body.pointsSpent);
    if (!Number.isSafeInteger(pointsSpent) || pointsSpent < 0 || pointsSpent > 1e9) {
      throw Error('Số điểm thực trừ phải là số nguyên không âm.');
    }
    const redeemedMs = body.redeemedAt ? Date.parse(body.redeemedAt) : Date.now();
    if (!Number.isFinite(redeemedMs)) throw Error('Thời điểm đổi quà không hợp lệ.');
    const redeemedAt = new Date(redeemedMs).toISOString();
    const expiresAt = new Date(redeemedMs + snapshot.config.rewardDurationDays * DAY_MS).toISOString();
    const note = String(body.note || '').trim().slice(0, 200);
    return {wallet, rewardId, pointsSpent, redeemedAt, expiresAt, note};
  }

  function validateWishlistInput(body) {
    const name = String(body.name || '').trim().slice(0, 120);
    if (!name) throw Error('Nhập tên món đồ cần mua.');
    const category = VALID_CATEGORIES.has(body.category) ? body.category : 'other';
    const priceMin = Number(body.priceMin);
    if (!Number.isSafeInteger(priceMin) || priceMin < 0 || priceMin > 1e9) {
      throw Error('Giá tối thiểu phải là số nguyên không âm.');
    }
    const rawMax = body.priceMax === '' || body.priceMax === null || body.priceMax === undefined ? priceMin : Number(body.priceMax);
    if (!Number.isSafeInteger(rawMax) || rawMax < priceMin || rawMax > 1e9) {
      throw Error('Giá tối đa phải lớn hơn hoặc bằng giá tối thiểu.');
    }
    const note = String(body.note || '').trim().slice(0, 400);
    const priority = body.priority === 'urgent' ? 'urgent' : body.priority === 'high' ? 'high' : 'normal';
    const status = body.status === 'bought' ? 'bought' : 'pending';
    return {name, category, priceMin, priceMax: rawMax, note, priority, status};
  }

  function ensureDefaultGroup(ownerUserId) {
    const uid = String(ownerUserId || DEFAULT_OWNER_ID);
    const existing = listGroupsStmt.all(uid);
    if (existing.length > 0) return existing;
    const nowIso = new Date().toISOString();
    const id = uid === DEFAULT_OWNER_ID ? DEFAULT_GROUP_ID : `grp_${uid}_default`;
    const initialJson = JSON.stringify({
      config: planner.DEFAULTS,
      rewardValues: DEFAULT_REWARD_VALUES,
      selectedWalletIds: [],
    });
    insertGroupStmt.run(id, uid, 'Nhóm quà mặc định', null, initialJson, 0, nowIso, nowIso);
    return listGroupsStmt.all(uid);
  }

  function forUser(ownerUserId = DEFAULT_OWNER_ID) {
    const uid = String(ownerUserId || DEFAULT_OWNER_ID);

    function resolveGroupRow(groupId) {
      if (groupId) {
        const found = getGroupStmt.get(groupId, uid);
        if (found) return found;
      }
      const all = ensureDefaultGroup(uid);
      return all[0];
    }

    function listGroups() {
      return ensureDefaultGroup(uid).map(row => {
        const g = parseGroupRow(row);
        return {
          id: g.id,
          name: g.name,
          imageUrl: g.imageUrl,
          version: g.version,
          selectedCount: g.selectedCount,
          config: g.config,
          rewardValues: g.rewardValues,
        };
      });
    }

    function buildRawClusters(selected, assignedElsewhere) {
      return getClusters(uid).map(row => {
        const payload = JSON.parse(row.payload || '{}');
        const seen = new Set();
        const wallets = (Array.isArray(payload.accounts) ? payload.accounts : []).flatMap(account => {
          if (typeof account.email !== 'string' || !account.email.trim()) return [];
          const email = account.email.trim().toLowerCase();
          if (seen.has(email)) return [];
          seen.add(email);
          const id = row.id + ':' + crypto.createHash('sha256').update(email).digest('hex').slice(0, 24);
          const value = account.lastPoints;
          const balance = ['number', 'string'].includes(typeof value) && String(value).trim() !== '' &&
            Number.isFinite(Number(value)) && Number(value) >= 0 ? Number(value) : null;
          const owner = assignedElsewhere.get(id) || null;
          return [{
            id,
            accountKey: email,
            name: account.email,
            clusterId: row.id,
            clusterName: row.name,
            balance,
            rawBalance: balance,
            pendingSpent: 0,
            selected: selected.has(id),
            assignedGroupId: owner ? owner.id : null,
            assignedGroupName: owner ? owner.name : null,
            updatedAt: row.receivedAt || null,
            accountLastRunAt: account.lastEndAt || account.apiLastRunAt || null,
          }];
        });
        return {id: row.id, name: row.name, updatedAt: row.receivedAt || null, wallets};
      });
    }

    function getWalletOwnersExcluding(excludeGroupId) {
      const owners = new Map();
      for (const row of ensureDefaultGroup(uid)) {
        if (row.id === excludeGroupId) continue;
        const g = parseGroupRow(row);
        for (const wid of g.selectedWalletIds) {
          if (!owners.has(wid)) owners.set(wid, {id: g.id, name: g.name});
        }
      }
      return owners;
    }

    function view(groupId = null) {
      const row = resolveGroupRow(groupId);
      const active = parseGroupRow(row);
      const selected = new Set(active.selectedWalletIds);
      const assignedElsewhere = getWalletOwnersExcluding(active.id);
      const clusters = buildRawClusters(selected, assignedElsewhere);
      const rawWallets = clusters.flatMap(c => c.wallets);

      const nowIso = new Date().toISOString();
      for (const w of rawWallets) {
        if (w.balance === null) continue;
        const snapAt = w.updatedAt || nowIso;
        const existing = getWalletLastKnown.get(w.id);
        if (!existing) {
          upsertWalletLastKnown.run(w.id, w.name, w.clusterId, w.balance, snapAt, null, null, nowIso);
        } else if (snapshotIsNewer(snapAt, existing.last_snapshot_at) || existing.last_balance !== w.balance) {
          upsertWalletLastKnown.run(
            w.id, w.name, w.clusterId, w.balance, snapAt,
            existing.last_balance, existing.last_snapshot_at, nowIso
          );
        }
      }

      const redemptions = listRedemptionsByGroupStmt.all(active.id, uid).map(mapRedemptionRow);
      // A cluster may resend the same account balance in a later snapshot.
      const balancesObservedAt = new Map();
      let oldestObservation = Infinity;
      for (const w of rawWallets) {
        if (w.rawBalance === null) continue;
        const observedAt = Date.parse(w.accountLastRunAt) || Date.parse(w.updatedAt);
        if (!Number.isFinite(observedAt)) continue;
        balancesObservedAt.set(w.id, observedAt);
        oldestObservation = Math.min(oldestObservation, observedAt);
      }
      const pendingIds = new Set();
      if (balancesObservedAt.size) {
        const firstObservation = new Date(oldestObservation).toISOString();
        const walletsById = new Map(rawWallets.map(w => [w.id, w]));
        for (const r of listSpendingSinceStmt.all(uid, firstObservation, nowIso)) {
          if (!(Date.parse(r.redeemed_at) > balancesObservedAt.get(r.wallet_id))) continue;
          walletsById.get(r.wallet_id).pendingSpent += r.points_spent;
          pendingIds.add(r.id);
        }
        for (const w of rawWallets) {
          if (w.pendingSpent > 0) w.balance = Math.max(0, w.rawBalance - w.pendingSpent);
        }
      }
      let latestExpiryMs = Date.parse(active.config.currentRewardExpiresAt || '') || 0;
      for (const r of redemptions) {
        if (pendingIds.has(r.id)) r.status = 'pending_sync';
        const expMs = Date.parse(r.expiresAt || '');
        if (Number.isFinite(expMs) && expMs > latestExpiryMs) latestExpiryMs = expMs;
      }

      const effectiveExpiresAt = latestExpiryMs > 0 ? new Date(latestExpiryMs).toISOString() : null;
      const wishlist = listWishlistByGroupStmt.all(active.id, uid).map(mapWishlistRow);
      const inputRevision = crypto.createHash('sha256')
        .update(JSON.stringify({
          ownerUserId: uid,
          groupId: active.id,
          wallets: rawWallets,
          effectiveExpiresAt,
          rewardValues: active.rewardValues,
          redemptions,
          wishlist: wishlist.map(w => [w.id, w.category, w.priceMin, w.priceMax, w.priority, w.status, w.updatedAt]),
        }))
        .digest('hex');

      return {
        groupId: active.id,
        group: {id: active.id, name: active.name, imageUrl: active.imageUrl},
        groups: listGroups(),
        version: active.version,
        config: active.config,
        rewardValues: active.rewardValues,
        selectedWalletIds: active.selectedWalletIds,
        effectiveExpiresAt,
        clusters,
        wallets: rawWallets,
        redemptions,
        wishlist,
        inputRevision,
      };
    }

    function createGroup(body = {}) {
      const name = String(body.name || '').trim().slice(0, 80);
      if (!name) throw Error('Nhập tên nhóm quà.');
      const all = ensureDefaultGroup(uid);
      if (all.length >= 20) throw Error('Tối đa 20 nhóm quà.');
      const id = `grp_${crypto.randomUUID().slice(0, 12)}`;
      const imageFile = body.imageData ? saveImageData(id, body.imageData) : null;
      const nowIso = new Date().toISOString();
      const sortOrder = all.length ? Math.max(...all.map(g => g.sort_order)) + 1 : 0;
      const json = JSON.stringify({
        config: planner.validate(body.config || {}),
        rewardValues: validateRewardValues(body.rewardValues || {}),
        selectedWalletIds: [],
      });
      insertGroupStmt.run(id, uid, name, imageFile, json, sortOrder, nowIso, nowIso);
      invalidateCache();
      return {group: parseGroupRow(getGroupStmt.get(id, uid)), state: view(id)};
    }

    function updateGroup(groupId, body = {}) {
      const existing = getGroupStmt.get(groupId, uid);
      if (!existing) throw Error('Không tìm thấy nhóm quà.');
      const name = body.name !== undefined ? String(body.name || '').trim().slice(0, 80) : existing.name;
      if (!name) throw Error('Nhập tên nhóm quà.');
      let imageFile = existing.image_file;
      if (body.removeImage) {
        removeImageFile(existing.image_file);
        imageFile = null;
      } else if (body.imageData) {
        const nextFile = saveImageData(groupId, body.imageData);
        removeImageFile(existing.image_file);
        imageFile = nextFile;
      }
      const nowIso = new Date().toISOString();
      updateGroupMetaStmt.run(name, imageFile, nowIso, groupId, uid);
      invalidateCache();
      return {group: parseGroupRow(getGroupStmt.get(groupId, uid)), state: view(groupId)};
    }

    function deleteGroup(groupId) {
      const existing = getGroupStmt.get(groupId, uid);
      if (!existing) throw Error('Không tìm thấy nhóm quà.');
      const all = listGroupsStmt.all(uid);
      if (all.length <= 1) throw Error('Không thể xóa nhóm quà duy nhất còn lại.');
      const wlItems = listWishlistByGroupStmt.all(groupId, uid);
      for (const item of wlItems) removeImageFile(item.image_file);
      removeImageFile(existing.image_file);
      deleteWishlistByGroupStmt.run(groupId, uid);
      deleteRedemptionsByGroupStmt.run(groupId, uid);
      deleteGroupStmt.run(groupId, uid);
      invalidateCache();
      const nextGroup = listGroupsStmt.all(uid)[0];
      return {deleted: true, state: view(nextGroup.id)};
    }

    function configure(body, groupId = null) {
      const current = view(groupId || body.groupId);
      if (body.version !== current.version) throw Error('Cấu hình đã đổi ở phiên khác. Tải lại trang trước khi lưu.');
      if (!Array.isArray(body.selectedWalletIds) || body.selectedWalletIds.length > 200 ||
          body.selectedWalletIds.some(id => typeof id !== 'string')) throw Error('Chọn tối đa 200 tài khoản.');
      const byId = new Map(current.wallets.map(w => [w.id, w]));
      const ids = [...new Set(body.selectedWalletIds)];
      for (const id of ids) {
        const w = byId.get(id);
        if (!w) throw Error('Tài khoản đã bị xóa hoặc cluster chưa được duyệt. Tải lại danh sách.');
        if (w.assignedGroupId) {
          throw Error(`Tài khoản ${w.name} đang thuộc nhóm “${w.assignedGroupName}”. Hãy bỏ chọn ở nhóm đó trước.`);
        }
      }
      const config = planner.validate(body.config);
      const rewardValues = body.rewardValues ? validateRewardValues(body.rewardValues) : current.rewardValues;
      const nowIso = new Date().toISOString();
      const saved = updateGroupJsonStmt.run(
        JSON.stringify({config, rewardValues, selectedWalletIds: ids}),
        nowIso,
        current.groupId,
        uid,
        current.version
      );
      if (!saved.changes) throw Error('Cấu hình đã thay đổi. Tải lại trang.');
      invalidateCache();
      return view(current.groupId);
    }

    function saveRewardValues(body, groupId = null) {
      const row = resolveGroupRow(groupId || body.groupId);
      const active = parseGroupRow(row);
      const rewardValues = validateRewardValues(body);
      const nowIso = new Date().toISOString();
      forceUpdateGroupJsonStmt.run(
        JSON.stringify({config: active.config, rewardValues, selectedWalletIds: active.selectedWalletIds}),
        nowIso,
        active.id,
        uid
      );
      invalidateCache(active.id);
      return view(active.id);
    }

    function createRedemption(body, groupId = null) {
      const snapshot = view(groupId || body.groupId);
      const {wallet, rewardId, pointsSpent, redeemedAt, expiresAt, note} = validateRedemptionInput(body, snapshot);
      const nowIso = new Date().toISOString();
      const id = `rdm_${crypto.randomUUID()}`;
      insertRedemptionStmt.run(
        id, snapshot.groupId, uid, wallet.id, wallet.name, wallet.clusterId, wallet.clusterName,
        rewardId, pointsSpent, redeemedAt, expiresAt, note,
        wallet.rawBalance, wallet.updatedAt, 'reconciled', null, nowIso, nowIso, nowIso
      );
      invalidateCache(snapshot.groupId);
      const state = view(snapshot.groupId);
      return {redemption: state.redemptions.find(r => r.id === id) || mapRedemptionRow(getRedemptionStmt.get(id, uid)), state};
    }

    function updateRedemption(id, body) {
      const existing = getRedemptionStmt.get(id, uid);
      if (!existing) throw Error('Không tìm thấy bản ghi đánh dấu đổi quà.');
      const snapshot = view(existing.group_id);
      const merged = {
        walletId: body.walletId ?? existing.wallet_id,
        rewardId: body.rewardId ?? existing.reward_id,
        pointsSpent: body.pointsSpent ?? existing.points_spent,
        redeemedAt: body.redeemedAt ?? existing.redeemed_at,
        note: body.note ?? existing.note,
      };
      const {wallet, rewardId, pointsSpent, redeemedAt, expiresAt, note} = validateRedemptionInput(merged, snapshot);
      const nowIso = new Date().toISOString();
      updateRedemptionStmt.run(
        wallet.id, wallet.name, wallet.clusterId, wallet.clusterName,
        rewardId, pointsSpent, redeemedAt, expiresAt, note,
        wallet.rawBalance, wallet.updatedAt, 'reconciled', null, nowIso, nowIso, id, uid
      );
      invalidateCache(existing.group_id);
      const state = view(existing.group_id);
      return {redemption: state.redemptions.find(r => r.id === id) || mapRedemptionRow(getRedemptionStmt.get(id, uid)), state};
    }

    function deleteRedemption(id) {
      const existing = getRedemptionStmt.get(id, uid);
      if (!existing) throw Error('Không tìm thấy bản ghi đánh dấu đổi quà.');
      deleteRedemptionStmt.run(id, uid);
      invalidateCache(existing.group_id);
      return {deleted: true, state: view(existing.group_id)};
    }

    function listRedemptions(groupId = null) {
      return view(groupId).redemptions;
    }

    function listWishlist(groupId = null) {
      const row = resolveGroupRow(groupId);
      return listWishlistByGroupStmt.all(row.id, uid).map(mapWishlistRow);
    }

    function createWishlistItem(body, groupId = null) {
      const row = resolveGroupRow(groupId || body.groupId);
      const {name, category, priceMin, priceMax, note, priority, status} = validateWishlistInput(body);
      const id = `wl_${crypto.randomUUID().slice(0, 16)}`;
      const imageFile = body.imageData ? saveImageData(id, body.imageData) : null;
      const nowIso = new Date().toISOString();
      insertWishlistStmt.run(id, row.id, uid, name, category, priceMin, priceMax, note, imageFile, priority, status, nowIso, nowIso);
      invalidateCache(row.id);
      return {item: mapWishlistRow(getWishlistStmt.get(id, uid)), state: view(row.id)};
    }

    function updateWishlistItem(id, body) {
      const existing = getWishlistStmt.get(id, uid);
      if (!existing) throw Error('Không tìm thấy món đồ.');
      const merged = {
        name: body.name ?? existing.name,
        category: body.category ?? existing.category,
        priceMin: body.priceMin ?? existing.price_min,
        priceMax: body.priceMax !== undefined ? body.priceMax : existing.price_max,
        note: body.note ?? existing.note,
        priority: body.priority ?? existing.priority,
        status: body.status ?? existing.status,
      };
      const {name, category, priceMin, priceMax, note, priority, status} = validateWishlistInput(merged);
      let imageFile = existing.image_file;
      if (body.removeImage) {
        removeImageFile(existing.image_file);
        imageFile = null;
      } else if (body.imageData) {
        const nextFile = saveImageData(id, body.imageData);
        removeImageFile(existing.image_file);
        imageFile = nextFile;
      }
      const nowIso = new Date().toISOString();
      updateWishlistStmt.run(name, category, priceMin, priceMax, note, imageFile, priority, status, nowIso, id, uid);
      invalidateCache(existing.group_id);
      return {item: mapWishlistRow(getWishlistStmt.get(id, uid)), state: view(existing.group_id)};
    }

    function deleteWishlistItem(id) {
      const existing = getWishlistStmt.get(id, uid);
      if (!existing) throw Error('Không tìm thấy món đồ.');
      deleteWishlistStmt.run(id, uid);
      removeImageFile(existing.image_file);
      invalidateCache(existing.group_id);
      return {deleted: true, state: view(existing.group_id)};
    }

    async function analyze(groupId = null) {
      const snapshot = view(groupId);
      const gid = snapshot.groupId;
      const effectiveConfig = {
        ...snapshot.config,
        currentRewardExpiresAt: snapshot.effectiveExpiresAt,
      };
      const key = JSON.stringify([
        uid,
        gid,
        snapshot.version,
        snapshot.inputRevision,
        Math.floor(Date.now() / 60000),
        Date.parse(effectiveConfig.currentRewardExpiresAt || '') > Date.now(),
      ]);
      const cached = cachedByGroup.get(gid);
      if (cached?.key === key) return cached.result;
      if (runningByGroup.has(gid)) { await runningByGroup.get(gid); return analyze(gid); }

      const promise = new Promise((resolve, reject) => {
        const worker = new Worker(path.join(__dirname, 'planner-worker.js'), {
          workerData: {clusters: snapshot.wallets, config: effectiveConfig, options: {untilYear: 2030}},
        });
        const timeout = setTimeout(() => {
          worker.terminate();
          reject(Error('Tính toán chưa hoàn tất trong thời gian cho phép. Chưa có kết quả được xác nhận.'));
        }, 15000);
        worker.once('message', message => {
          clearTimeout(timeout);
          if (message.error) reject(Error(message.error));
          else {
            const shoppingPlan = shopping.planShopping(
              snapshot.wishlist,
              message.report.transactions,
              snapshot.rewardValues
            );
            resolve({
              ...message.report,
              groupId: gid,
              group: snapshot.group,
              version: snapshot.version,
              inputRevision: snapshot.inputRevision,
              rewardValues: snapshot.rewardValues,
              redemptions: snapshot.redemptions,
              wishlist: snapshot.wishlist,
              shopping: shoppingPlan,
            });
          }
        });
        worker.once('error', error => { clearTimeout(timeout); reject(error); });
        worker.once('exit', code => { clearTimeout(timeout); if (code !== 0) reject(Error('Tác vụ tính toán đã dừng.')); });
      });
      runningByGroup.set(gid, promise);
      let result;
      try { result = await promise; } finally { runningByGroup.delete(gid); }
      const latest = view(gid);
      if (latest.version !== snapshot.version || latest.inputRevision !== snapshot.inputRevision) return analyze(gid);
      cachedByGroup.set(gid, {key, result});
      return result;
    }

    async function analyzeAllSummary() {
      const groups = listGroups();
      const summaries = await Promise.all(groups.map(async g => {
        const r = await analyze(g.id);
        return {
          groupId: g.id,
          name: g.name,
          imageUrl: g.imageUrl,
          selectedCount: r.selectedCount,
          error: r.error || null,
          next: r.next || null,
          supportPoints: r.support?.points ?? 0,
          premiumStart: r.premiumStart || null,
        };
      }));
      return {groups: summaries};
    }

    function ownsImageFile(filename) {
      return Boolean(ownsGroupImageStmt.get(uid, filename) || ownsWishlistImageStmt.get(uid, filename));
    }

    function deleteUserData() {
      const groups = listGroupsStmt.all(uid);
      for (const g of groups) {
        const wlItems = listWishlistByGroupStmt.all(g.id, uid);
        for (const item of wlItems) removeImageFile(item.image_file);
        removeImageFile(g.image_file);
        deleteWishlistByGroupStmt.run(g.id, uid);
        deleteRedemptionsByGroupStmt.run(g.id, uid);
        deleteGroupStmt.run(g.id, uid);
      }
      invalidateCache();
    }

    return {
      listGroups,
      createGroup,
      updateGroup,
      deleteGroup,
      view,
      configure,
      saveRewardValues,
      analyze,
      analyzeAllSummary,
      listRedemptions,
      createRedemption,
      updateRedemption,
      deleteRedemption,
      listWishlist,
      createWishlistItem,
      updateWishlistItem,
      deleteWishlistItem,
      ownsImageFile,
      deleteUserData,
    };
  }

  const defaultScope = forUser(DEFAULT_OWNER_ID);
  return {
    ...defaultScope,
    forUser,
  };
};
