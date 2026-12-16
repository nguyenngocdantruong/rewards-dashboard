'use strict';
const crypto = require('node:crypto');

const ADMIN_USER_ID = 'admin';
const USERNAME_RE = /^[a-zA-Z0-9._-]{3,40}$/;

function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(String(password), salt, 64).toString('hex');
  return `scrypt:${salt}:${hash}`;
}

function verifyPassword(password, stored) {
  if (typeof stored !== 'string' || !stored.startsWith('scrypt:')) return false;
  const parts = stored.split(':');
  if (parts.length !== 3) return false;
  const [, salt, expectedHex] = parts;
  if (!salt || !expectedHex) return false;
  const actual = crypto.scryptSync(String(password || ''), salt, 64);
  const expected = Buffer.from(expectedHex, 'hex');
  return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
}

function safeEqual(a, b) {
  const ba = Buffer.from(String(a || ''));
  const bb = Buffer.from(String(b || ''));
  return ba.length === bb.length && crypto.timingSafeEqual(ba, bb);
}

function generateIngestToken() {
  return `rc_${crypto.randomBytes(24).toString('hex')}`;
}

module.exports = function createUsersStore(db, { adminUsername, adminPassword, legacyIngestToken } = {}) {
  db.exec(`CREATE TABLE IF NOT EXISTS users (
    id TEXT PRIMARY KEY,
    username TEXT NOT NULL UNIQUE COLLATE NOCASE,
    password_hash TEXT NOT NULL,
    role TEXT NOT NULL DEFAULT 'user' CHECK(role IN ('admin', 'user')),
    ingest_token TEXT NOT NULL UNIQUE,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  ) STRICT`);

  db.exec("CREATE TABLE IF NOT EXISTS authentik_identities (subject TEXT PRIMARY KEY, user_id TEXT UNIQUE NOT NULL)");
  const countUsersStmt = db.prepare('SELECT COUNT(*) AS cnt FROM users');
  const getByIdStmt = db.prepare('SELECT * FROM users WHERE id = ?');
  const getByUsernameStmt = db.prepare('SELECT * FROM users WHERE username = ? COLLATE NOCASE');
  const getByIngestTokenStmt = db.prepare('SELECT * FROM users WHERE ingest_token = ?');
  const listAllStmt = db.prepare('SELECT id, username, role, ingest_token AS ingestToken, created_at AS createdAt, updated_at AS updatedAt FROM users ORDER BY CASE role WHEN \'admin\' THEN 0 ELSE 1 END, created_at ASC');
  const insertStmt = db.prepare('INSERT INTO users (id, username, password_hash, role, ingest_token, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)');
  const updatePassStmt = db.prepare('UPDATE users SET password_hash = ?, updated_at = ? WHERE id = ?');
  const updateTokenStmt = db.prepare('UPDATE users SET ingest_token = ?, updated_at = ? WHERE id = ?');
  const deleteStmt = db.prepare('DELETE FROM users WHERE id = ?');
  const countAdminsStmt = db.prepare("SELECT COUNT(*) AS cnt FROM users WHERE role = 'admin'");

  // Seed default admin on first boot
  if (countUsersStmt.get().cnt === 0 && adminUsername && adminPassword) {
    const nowIso = new Date().toISOString();
    const initialToken = String(legacyIngestToken || '').trim() || generateIngestToken();
    insertStmt.run(
      ADMIN_USER_ID,
      String(adminUsername).trim(),
      hashPassword(adminPassword),
      'admin',
      initialToken,
      nowIso,
      nowIso
    );
  }

  function toPublic(row) {
    if (!row) return null;
    return {
      id: row.id,
      username: row.username,
      role: row.role,
      ingestToken: row.ingest_token ?? row.ingestToken,
      createdAt: row.created_at ?? row.createdAt,
      updatedAt: row.updated_at ?? row.updatedAt,
    };
  }

  function authenticate(username, password) {
    const row = getByUsernameStmt.get(String(username || '').trim());
    if (!row) return null;
    if (!verifyPassword(password, row.password_hash)) return null;
    return toPublic(row);
  }

  function findById(id) {
    return toPublic(getByIdStmt.get(String(id || '')));
  }

  function findByIngestToken(token) {
    const raw = String(token || '').trim();
    if (!raw) return null;
    const direct = getByIngestTokenStmt.get(raw);
    if (direct && safeEqual(direct.ingest_token, raw)) return toPublic(direct);
    // Backward compatibility: if legacy global token is still configured and admin regenerated their token,
    // allow legacy token ONLY if no user matches directly and it matches legacyIngestToken
    if (legacyIngestToken && safeEqual(raw, legacyIngestToken)) {
      const admin = getByIdStmt.get(ADMIN_USER_ID);
      if (admin) return toPublic(admin);
    }
    return null;
  }

  function listUsers() {
    return listAllStmt.all().map(row => ({
      id: row.id,
      username: row.username,
      role: row.role,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    }));
  }

  function createUser({ username, password, role = 'user' } = {}) {
    const cleanUser = String(username || '').trim();
    if (!USERNAME_RE.test(cleanUser)) {
      throw Error('Tên đăng nhập 3–40 ký tự (chỉ gồm chữ, số, ., _, -).');
    }
    const cleanPass = String(password || '');
    if (cleanPass.length < 6 || cleanPass.length > 128) {
      throw Error('Mật khẩu cần từ 6 đến 128 ký tự.');
    }
    const cleanRole = role === 'admin' ? 'admin' : 'user';
    if (getByUsernameStmt.get(cleanUser)) {
      throw Error('Tên đăng nhập đã tồn tại.');
    }
    const id = `usr_${crypto.randomUUID().slice(0, 12)}`;
    const nowIso = new Date().toISOString();
    const token = generateIngestToken();
    insertStmt.run(id, cleanUser, hashPassword(cleanPass), cleanRole, token, nowIso, nowIso);
    return toPublic(getByIdStmt.get(id));
  }

  function changePassword(userId, { currentPassword, newPassword, force = false } = {}) {
    const row = getByIdStmt.get(String(userId || ''));
    if (!row) throw Error('Không tìm thấy tài khoản.');
    if (!force && !verifyPassword(currentPassword, row.password_hash)) {
      throw Error('Mật khẩu hiện tại không đúng.');
    }
    const nextPass = String(newPassword || '');
    if (nextPass.length < 6 || nextPass.length > 128) {
      throw Error('Mật khẩu mới cần từ 6 đến 128 ký tự.');
    }
    updatePassStmt.run(hashPassword(nextPass), new Date().toISOString(), row.id);
    return { ok: true };
  }

  function regenerateIngestToken(userId) {
    const row = getByIdStmt.get(String(userId || ''));
    if (!row) throw Error('Không tìm thấy tài khoản.');
    const nextToken = generateIngestToken();
    updateTokenStmt.run(nextToken, new Date().toISOString(), row.id);
    return toPublic(getByIdStmt.get(row.id));
  }

  function deleteUser(userId, actorUserId = null) {
    const row = getByIdStmt.get(String(userId || ''));
    if (!row) throw Error('Không tìm thấy tài khoản.');
    if (row.id === ADMIN_USER_ID) throw Error('Không thể xóa tài khoản quản trị mặc định.');
    if (actorUserId && row.id === actorUserId) throw Error('Không thể tự xóa tài khoản đang đăng nhập.');
    if (row.role === 'admin' && countAdminsStmt.get().cnt <= 1) {
      throw Error('Không thể xóa quản trị viên cuối cùng.');
    }
    deleteStmt.run(row.id);
    return { deleted: true, id: row.id, username: row.username };
  }

  function provision({ username, isAdmin = false } = {}) {
    if (isAdmin) {
      return toPublic(getByIdStmt.get(ADMIN_USER_ID));
    }
    const raw = String(username || '').trim();
    if (!raw) return null;
    const sanitized = USERNAME_RE.test(raw) ? raw : "sso_" + crypto.createHash("sha256").update(raw).digest("hex").slice(0,32);
    const cleanUser = sanitized.length >= 3 ? sanitized : `sso_${sanitized || 'user'}`;

    const existing = getByUsernameStmt.get(cleanUser);
    if (existing) {
      if (existing.role === 'admin') return null;
      return toPublic(existing);
    }

    const id = `usr_${crypto.randomUUID().slice(0, 12)}`;
    const nowIso = new Date().toISOString();
    const token = generateIngestToken();
    const randomPass = crypto.randomBytes(32).toString('hex');
    try {
      insertStmt.run(id, cleanUser, hashPassword(randomPass), 'user', token, nowIso, nowIso);
      return toPublic(getByIdStmt.get(id));
    } catch {
      const raced = getByUsernameStmt.get(cleanUser);
      return raced && raced.role !== 'admin' ? toPublic(raced) : null;
    }
  }

  function findOrProvisionSsoUser({ username, isAdmin = false, subject = "" }) {
    if (isAdmin) return provision({username,isAdmin});
    const key = String(subject).trim();
    if (key) {
      const binding=db.prepare("SELECT user_id FROM authentik_identities WHERE subject=?").get(key);
      if(binding) return findById(binding.user_id);
    }
    const user=provision({username});
    if(!user) return null;
    const bound=db.prepare("SELECT subject FROM authentik_identities WHERE user_id=?").get(user.id);
    if(bound && bound.subject!==key)return null;
    if(key && !bound)db.prepare("INSERT INTO authentik_identities VALUES(?,?)").run(key,user.id);
    return user;
  }

  return {
    ADMIN_USER_ID,
    authenticate,
    findById,
    findByIngestToken,
    findOrProvisionSsoUser,
    listUsers,
    createUser,
    changePassword,
    regenerateIngestToken,
    deleteUser,
  };
};
